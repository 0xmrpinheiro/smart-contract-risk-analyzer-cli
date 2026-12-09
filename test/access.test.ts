import { describe, expect, test } from "vitest"

import { analyzeSource } from "./helpers"

// Each case is one function (or a few lines) inside a contract with the state below.

const TYPES = `
interface IERC20 { function transfer(address to, uint256 a) external returns (bool); function transferFrom(address f, address t, uint256 a) external returns (bool); function approve(address s, uint256 a) external returns (bool); function mint(address to, uint256 a) external; function burn(address from, uint256 a) external; function balanceOf(address a) external view returns (uint256); }
interface ICore { function isGovernor(address a) external view returns (bool); }
interface IAuth { function hasRole(bytes32 r, address a) external view returns (bool); }
library LibOwner { function enforceIsContractOwner() internal view { require(msg.sender == ds().contractOwner); } function setContractOwner(address o) internal { ds().contractOwner = o; } struct DS { address contractOwner; } function ds() internal pure returns (DS storage s) { assembly { s.slot := 1 } } }
`
const STATE = `
address owner; address pending; uint256 fee; uint256 rate; address treasury; address token; IERC20 asset; uint256 totalSupply; uint256 highestBid; address highestBidder; uint256 index;
bool saleActive; bool tradingEnabled; bool open; address[] owners; uint256 constant MAX = 3; uint256 reward;
enum Role { None, User, Admin } struct User { bool isAdmin; uint256 level; uint256 amount; } struct Config { uint256 fee; uint256 rate; } Config config;
struct Order { address maker; uint256 amount; } struct Store { uint256 fee; }
mapping(address => User) users; mapping(address => Role) roles; mapping(address => uint256) wards; mapping(address => bool) isAdmin; mapping(address => uint256) balances; mapping(address => uint256) shares; mapping(address => uint256) last; mapping(address => uint256) level; mapping(uint256 => address) ownerOf; mapping(address => uint256) balanceOf; mapping(uint256 => uint256) price; mapping(address => mapping(address => bool)) approved; mapping(address => mapping(address => uint256)) allowance; mapping(address => bool) member; mapping(address => uint256) released; mapping(address => uint256) votes; mapping(address => uint256) deposits; mapping(uint256 => bool) paid;
EnumerableSet.AddressSet admins; ICore core; IAuth auth;
function _store() internal pure returns (Store storage s) { assembly { s.slot := 5 } }
function getOwner() internal view returns (address) { address o = owner; return o; }
function _mint(address to, uint256 a) internal { totalSupply += a; balances[to] += a; }
function _burn(address from, uint256 a) internal { balances[from] -= a; totalSupply -= a; }
`

async function report(members: string): Promise<string[]> {
	const source = `${TYPES}\ncontract T {${STATE}\n${members}\n}`
	const { findings } = await analyzeSource(source)
	return findings
		.filter((finding) => finding.ruleId === "missing-access-control")
		.map(({ functionName, confidence }) =>
			confidence === "low" ? `${functionName}?` : `${functionName}`,
		)
}

function cases(title: string, expected: string[], rows: Array<[name: string, members: string]>) {
	describe(title, () => {
		for (const [name, members] of rows) {
			test(name, async () => {
				expect(await report(members)).toEqual(expected)
			})
		}
	})
}

const guarded = (check: string): string => `function f(uint256 x) external { ${check} fee = x; }`

cases(
	"checks that protect a function",
	[],
	[
		["a struct field of the caller", guarded("require(users[msg.sender].isAdmin);")],
		["a role enum", guarded("require(roles[msg.sender] == Role.Admin);")],
		["a ward that must not be zero", guarded("if (wards[msg.sender] == 0) revert();")],
		["a ward that is not zero", guarded("require(wards[msg.sender] != 0);")],
		["a minimum level", guarded("require(level[msg.sender] >= 3);")],
		["a minimum level as constant", guarded("require(users[msg.sender].level >= MAX);")],
		["equal to false reverts", guarded("if (isAdmin[msg.sender] == false) revert();")],
		["a stored set", guarded("require(admins.contains(msg.sender));")],
		["another contract decides", guarded("require(core.isGovernor(msg.sender));")],
		["hasRole of another contract", guarded('require(auth.hasRole("x", msg.sender));')],
		["assembly", guarded("assembly { if iszero(eq(caller(), sload(0))) { revert(0, 0) } }")],
		["a local flag", guarded("bool ok; ok = msg.sender == owner; require(ok);")],
		[
			"a search loop",
			guarded(
				"bool found; for (uint256 i; i < owners.length; i++) { if (owners[i] == msg.sender) found = true; } require(found);",
			),
		],
		["a getter with a local", guarded("require(msg.sender == getOwner());")],
		["a pointer", guarded("User storage user = users[msg.sender]; require(user.isAdmin);")],
		["a memory copy", guarded("User memory user = users[msg.sender]; require(user.isAdmin);")],
		[
			"an early return",
			"function f(uint256 x) external { if (msg.sender != owner) return; fee = x; }",
		],
		[
			"an action inside the check",
			"function f(uint256 x) external { if (msg.sender == owner) { fee = x; } }",
		],
		[
			"a modifier with an if",
			"modifier m() { if (msg.sender == owner) _; } function f(uint256 x) external m { fee = x; }",
		],
		[
			"a modifier with else",
			"modifier ifAdmin() { if (msg.sender == owner) { _; } else { _fallback(); } } function _fallback() internal {} function f(uint256 x) external ifAdmin { fee = x; }",
		],
		[
			"a helper that always reverts",
			"error No(); function _fail() internal pure { revert No(); } modifier m() { if (msg.sender != owner) _fail(); _; } function f(uint256 x) external m { fee = x; }",
		],
		[
			"a revert in assembly",
			"modifier m() { if (msg.sender != owner) { assembly { revert(0, 0) } } _; } function f(uint256 x) external m { fee = x; }",
		],
		["a library check", guarded("LibOwner.enforceIsContractOwner();")],
		[
			"a modifier with a parameter",
			"modifier by(address o) { require(o == msg.sender || approved[o][msg.sender]); _; } function f(address from, uint256 a) external by(from) { balances[from] -= a; }",
		],
		[
			"nested ifs",
			"function f(address from, uint256 a) external { if (msg.sender != from) { if (!approved[from][msg.sender]) revert(); } balances[from] -= a; }",
		],
		[
			"an order maker",
			"function f(Order calldata order) external { require(order.maker == msg.sender); asset.transferFrom(order.maker, address(this), order.amount); }",
		],
		[
			"named arguments",
			"function _move(address from, address to, uint256 a) internal { balances[from] -= a; balances[to] += a; } function f(address to, uint256 a) external { _move({to: to, a: a, from: msg.sender}); }",
		],
		[
			"overloads with the same number of arguments",
			"function _set(address a, uint256 b) internal { level[a] = b; } function _set(uint256 a, uint256 b) internal { fee = a + b; } function f(uint256 x) external { _set(msg.sender, x); }",
		],
		[
			"a check ten calls deep",
			`${Array.from({ length: 10 }, (_, i) => `function c${i}() internal view { c${i + 1}(); }`).join(" ")} function c10() internal view { require(msg.sender == owner); } function f(uint256 x) external { c0(); fee = x; }`,
		],
	],
)

cases(
	"ordinary actions",
	[],
	[
		[
			"a vote",
			"function vote(address who) external { require(!member[msg.sender]); member[msg.sender] = true; votes[who] += 1; }",
		],
		["accrue", "function accrue(address market) external { last[market] = block.timestamp; }"],
		[
			"a pool for a token",
			"function createPool(address t) external { require(last[t] == 0); last[t] = block.timestamp; }",
		],
		[
			"mint after a transfer to the pair",
			"function mint(address to) external { uint256 a = asset.balanceOf(address(this)) - totalSupply; _mint(to, a); }",
		],
		[
			"release",
			"function release(address account) external { uint256 a = shares[account] - released[account]; released[account] += a; asset.transfer(account, a); }",
		],
		[
			"withdraw for a payee",
			"function withdraw(address payable payee) external { uint256 a = deposits[payee]; deposits[payee] = 0; payee.transfer(a); }",
		],
		[
			"claim for someone",
			"function getReward(address a) external { uint256 x = balances[a]; balances[a] = 0; asset.transfer(a, x); }",
		],
		[
			"burn of receipts pays",
			"function f(address to, uint256 s) external { asset.burn(msg.sender, s); asset.transfer(to, s); }",
		],
		[
			"a payment kept in a local variable",
			"function f(address to) external payable { uint256 v = msg.value; balances[to] += v; }",
		],
		[
			"a computed payout",
			"function f() external { uint256 r = core.earned(msg.sender); asset.transfer(msg.sender, r); }",
		],
		[
			"a bid",
			"function bid(uint256 a) external { asset.transferFrom(msg.sender, address(this), a); highestBid = a; highestBidder = msg.sender; }",
		],
		[
			"a pointer passed to a helper",
			"function _take(User storage u, uint256 a) internal { u.amount -= a; } function f(address to, uint256 a) external { _take(users[msg.sender], a); asset.transfer(to, a); }",
		],
		[
			"a flash loan",
			"function flash(address to, uint256 a) external { asset.transfer(to, a); asset.transferFrom(to, address(this), a); }",
		],
		[
			"deposit for another account",
			"function deposit(address to, uint256 a) external { asset.transferFrom(msg.sender, address(this), a); balances[to] += a; }",
		],
		[
			"allowance spending with a special case",
			"function transferFrom(address from, address to, uint256 a) external { if (from != msg.sender && allowance[from][msg.sender] != type(uint256).max) { require(allowance[from][msg.sender] >= a); allowance[from][msg.sender] -= a; } balances[from] -= a; balances[to] += a; }",
		],
		[
			"withdraw own balance",
			"function withdraw(uint256 a) external { balances[msg.sender] -= a; payable(msg.sender).transfer(a); }",
		],
		["own settings", "function set(uint256 a) external { level[msg.sender] = a; }"],
		["register", "function register() external { member[msg.sender] = true; }"],
	],
)

cases(
	"missing checks",
	["f"],
	[
		[
			"the whole balance goes to the caller",
			"function f() external { payable(msg.sender).transfer(address(this).balance); }",
		],
		[
			"the whole balance by call",
			'function f() external { (bool ok, ) = msg.sender.call{value: address(this).balance}(""); require(ok); }',
		],
		[
			"tokens go to the caller",
			"function f(uint256 x) external { asset.transfer(msg.sender, x); }",
		],
		["free credit", "function f(uint256 x) external { balances[msg.sender] += x; }"],
		["free mint", "function f(uint256 x) external { _mint(msg.sender, x); }"],
		["the caller becomes admin", "function f() external { isAdmin[msg.sender] = true; }"],
		["a setting times a constant", "function f(uint256 x) external { fee = x * 100; }"],
		["a setting through a cast", "function f(uint256 x) external { fee = uint256(uint96(x)); }"],
		["a setting through a library cast", "function f(uint256 x) external { fee = x.toUint96(); }"],
		["a struct setting", "function f(uint256 a, uint256 b) external { config = Config(a, b); }"],
		["two settings at once", "function f(uint256 a, uint256 b) external { (fee, rate) = (a, b); }"],
		["a new owner in the list", "function f(address o) external { owners.push(o); }"],
		["a price per item", "function f(uint256 id, uint256 p) external { price[id] = p; }"],
		["the owner of an item", "function f(uint256 id, address to) external { ownerOf[id] = to; }"],
		["a setting in namespaced storage", "function f(uint256 x) external { _store().fee = x; }"],
		[
			"a batch",
			"function f(address[] calldata to, uint256 x) external { for (uint256 i; i < to.length; i++) { asset.transfer(to[i], x); } }",
		],
		[
			"a time stamp is no payment",
			"function f(address to, uint256 x) external { last[msg.sender] = block.timestamp; asset.transfer(to, x); }",
		],
		[
			"no ether is no payment",
			"function f(address to, uint256 x) external payable { require(msg.value == 0); asset.transfer(to, x); }",
		],
		[
			"sender or receiver",
			"function f(address from, address to, uint256 x) external { require(msg.sender == from || msg.sender == to); balances[from] -= x; balances[to] += x; }",
		],
		[
			"an open path before the check",
			"function f(uint256 x) external { if (open) { fee = x; return; } require(msg.sender == owner); fee = x; }",
		],
		[
			"a helper that returns instead of reverting",
			"function _c() internal view returns (uint256) { if (!member[msg.sender]) return 0; return 1; } function f(uint256 x) external { _c(); fee = x; }",
		],
		[
			"a permissionless switch",
			"function isPermissionless() public view returns (bool) { return open; } function f(uint256 x) external { require(isPermissionless()); fee = x; }",
		],
		[
			"a check of the value",
			"function _verifyFee(uint256 x, uint256 m) internal pure {} function f(uint256 x) external { _verifyFee(x, MAX); fee = x; }",
		],
		["an admin set", "function f(address a) external { admins.add(a); }"],
		[
			"a library that sets the owner",
			"function f(address o) external { LibOwner.setContractOwner(o); }",
		],
		[
			"a storage slot",
			"function f(address o) external { StorageSlot.getAddressSlot(0x00).value = o; }",
		],
		["assembly storage", "function f(uint256 x) external { assembly { sstore(0, x) } }"],
		["approval for anyone", "function f(address s, uint256 x) external { asset.approve(s, x); }"],
		["mint on a token", "function f(address to, uint256 x) external { asset.mint(to, x); }"],
		[
			"sendValue",
			"function f(address payable to, uint256 x) external { Address.sendValue(to, x); }",
		],
		[
			"safeTransferETH",
			"function f(address to, uint256 x) external { TransferHelper.safeTransferETH(to, x); }",
		],
		[
			"a zero address replaced by the caller",
			"function f(address user, address to, uint256 x) external { if (user == address(0)) { user = msg.sender; } balances[user] -= x; asset.transfer(to, x); }",
		],
		[
			"burning the item of another owner",
			"function f(uint256 id) external { address o = ownerOf[id]; balances[o] -= 1; delete ownerOf[id]; }",
		],
		[
			"a flag that the caller may pass as true",
			"function f(uint256 x, bool ok) external { if (msg.sender == owner) { ok = true; } require(ok); fee = x; }",
		],
		["selfdestruct", "function f() external { selfdestruct(payable(msg.sender)); }"],
		[
			"first caller check is not enough",
			"function f(address o) external { require(o != msg.sender); owner = o; }",
		],
		[
			"a check inside a loop body that may not run",
			"function f(uint256 x, uint256 n) external { for (uint256 i; i < n; i++) { open = false; } fee = x; }",
		],
	],
)

cases(
	"checks that only look like checks",
	["f"],
	[
		[
			"a modifier that always runs the body",
			"modifier m() { if (msg.sender == owner) { _; } _; } function f(uint256 x) external m { fee = x; }",
		],
		[
			"a check whose result is ignored",
			"function f(uint256 x) external { bool ok = auth.checkRole(msg.sender); fee = ok ? x : x; }",
		],
		[
			"a payment that is only looked at",
			"function f(uint256 x) external payable { if (msg.value > 0) { index += 1; } fee = x; }",
		],
		[
			"a payment that is only copied",
			"function f(uint256 x) external payable { uint256 v = msg.value; fee = x; }",
		],
		[
			"a check in a loop that the caller can make run zero times",
			"function f(uint256 x, uint256 n) external { for (uint256 i; i < n; i++) { require(msg.sender == owner); } fee = x; }",
		],
		[
			"assembly that reverts for another reason",
			"function f(uint256 x) external { assembly { let c := caller() let ok := call(gas(), c, 0, 0, 0, 0, 0) if iszero(ok) { revert(0, 0) } } fee = x; }",
		],
	],
)

cases(
	"possible problems",
	["f?"],
	[
		[
			"code too deep to follow",
			`${Array.from({ length: 20 }, (_, i) => `function c${i}(uint256 x) internal { c${i + 1}(x); }`).join(" ")} function c20(uint256 x) internal { fee = x; } function f(uint256 x) external { c0(x); }`,
		],
		[
			"a computed payout next to an unknown call",
			"function f() external { core.note(msg.sender); uint256 r = core.all(); asset.transfer(msg.sender, r); }",
		],
		[
			"a payout after an unknown call",
			"function f(uint256 x) external { core.note(msg.sender); asset.transfer(msg.sender, x); }",
		],
		["a switch", "function f() external { saleActive = !saleActive; }"],
		["a switch that can only be turned on", "function f() external { tradingEnabled = true; }"],
		[
			"a check that may not run",
			"function f(uint256 x) external { for (uint256 i; i < index; i++) { require(msg.sender == owner); } fee = x; }",
		],
		[
			"a check in a loop over a list of a length that is checked",
			"function f(uint256 x, uint256 n) external { require(n >= MAX); for (uint256 i; i < n; i++) { require(msg.sender == owner); } fee = x; }",
		],
	],
)

describe("upgrades and inheritance", () => {
	const uups =
		"abstract contract UUPS { function upgradeTo(address a) external { _authorizeUpgrade(a); } function _authorizeUpgrade(address a) internal virtual; }"

	test("an empty upgrade check is reported, a real one is not", async () => {
		const { findings } = await analyzeSource(
			`${uups}\ncontract Open is UUPS { function _authorizeUpgrade(address a) internal override {} }\ncontract Safe is UUPS { address owner; function _authorizeUpgrade(address a) internal override { require(msg.sender == owner); } }`,
		)
		expect(
			findings
				.filter(({ ruleId }) => ruleId === "missing-access-control")
				.map(({ location, functionName }) => [location.line, functionName]),
		).toEqual([[2 + 0, "_authorizeUpgrade"]])
	})

	test("the second risky call is seen after a harmless one", async () => {
		const found = await report(
			'function f(address payable to, address t, bytes calldata d) external payable { (bool ok, ) = to.call{value: msg.value}(""); require(ok); (ok, ) = t.call(d); require(ok); }',
		)
		expect(found).toEqual(["f"])
	})
})

describe("odd code", () => {
	test("a local that uses its own name", async () => {
		expect(await report(guarded("bool ok = ok && msg.sender == owner; require(ok);"))).toBeDefined()
	})

	const slow: Array<[string, string]> = [
		[
			"eight levels with eight calls each",
			`${Array.from({ length: 8 }, (_, i) => `function c${i}(uint256 x) internal { ${`c${i + 1}(x);`.repeat(8)} }`).join(" ")} function c8(uint256 x) internal { index += x; } function f(uint256 x) external { c0(x); }`,
		],
		[
			"ten functions that call each other",
			`${Array.from({ length: 10 }, (_, i) => `function c${i}(uint256 x) internal { ${Array.from({ length: 10 }, (_, j) => `c${j}(x);`).join("")} }`).join(" ")} function f(uint256 x) external { c0(x); }`,
		],
		[
			"a chain of flags",
			guarded(
				`bool b0 = msg.sender == owner; ${Array.from({ length: 25 }, (_, i) => `bool b${i + 1} = b${i} && b${i};`).join(" ")} require(b25);`,
			),
		],
		[
			"deep helper results",
			`${Array.from({ length: 20 }, (_, i) => `function g${i}() internal view returns (address) { return open ? g${i + 1}() : g${i + 1}(); }`).join(" ")} function g20() internal view returns (address) { return owner; } function f(uint256 x) external { require(msg.sender == g0()); fee = x; }`,
		],
	]

	for (const [name, members] of slow) {
		test(`${name} stays fast`, { timeout: 4000 }, async () => {
			expect(await report(members)).toBeDefined()
		})
	}

	test("the order of many contracts that inherit a function does not matter", async () => {
		const heir = (index: number, isBad: boolean): string =>
			`contract H${index} is Base { function _auth() internal override { ${isBad ? "" : "require(msg.sender == owner);"} } }`
		for (const bad of [0, 19, 20, 29]) {
			const heirs = Array.from({ length: 30 }, (_, index) => heir(index, index === bad))
			const { findings } = await analyzeSource(
				`abstract contract Base { address owner; uint fee; function _auth() internal virtual; function setFee(uint f) external { _auth(); fee = f; } } ${heirs.join(" ")}`,
			)
			expect(findings.map(({ functionName }) => functionName)).toEqual(["setFee"])
		}
	})

	test("many early exits in helpers that call each other end", { timeout: 20_000 }, async () => {
		const calls = (index: number): string =>
			index < 11 ? `f${index + 1}(x); f${index + 1}(x);` : ""
		const functions = Array.from(
			{ length: 12 },
			(_, index) =>
				`function f${index}(uint x) public { ${calls(index)} fee = x; if (x == ${index}) return; fee = x + 1; if (x > 7) return; }`,
		)
		const { findings, warnings } = await analyzeSource(
			`contract C { uint fee; ${functions.join(" ")} }`,
		)
		expect(warnings).toEqual([])
		expect(findings).toHaveLength(12)
	})

	test("double inheritance twenty levels deep stays fast", { timeout: 4000 }, async () => {
		const levels = Array.from({ length: 20 }, (_, i) => {
			const bases = i === 0 ? "" : ` is A${i - 1}, B${i - 1}`
			return `contract A${i}${bases} {} contract B${i}${bases} {}`
		})
		await analyzeSource(`${levels.join("\n")}\ncontract T is A19, B19 { uint256 fee; }`)
	})
})
