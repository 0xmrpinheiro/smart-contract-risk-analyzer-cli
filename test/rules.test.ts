import { describe, expect, test } from "vitest"

import { builtInRules } from "../src/rules"
import { analyzeFixture, analyzeSource, fixturePath } from "./helpers"

/** `expected` lists every finding of the rule as `line` or `line:severity`. */
type Row = [name: string, source: string, expected: string[]]

function table(ruleId: string, rows: Row[]): void {
	describe(ruleId, () => {
		for (const [name, source, expected] of rows) {
			test(name, async () => {
				const { findings } = await analyzeSource(source)
				const actual = findings
					.filter((finding) => finding.ruleId === ruleId)
					.map(({ location, severity }) => [`${location.line}`, `${location.line}:${severity}`])
					.sort((left, right) => Number(left[0]) - Number(right[0]))

				expect(actual.map((options) => options[0])).toEqual(
					expected.map((item) => item.split(":")[0]),
				)
				for (const [index, item] of expected.entries()) {
					expect(actual[index]).toContain(item)
				}
			})
		}
	})
}

const OWNER = "address owner; constructor() { owner = msg.sender; }"
const LEDGER = "mapping(address => uint256) balances;"
const TOKEN =
	"interface IERC20 { function transfer(address to, uint256 a) external returns (bool); function transferFrom(address f, address t, uint256 a) external returns (bool); }"

describe("fixtures", () => {
	test("the vulnerable fixture triggers every built-in rule", async () => {
		const { result } = await analyzeFixture("plain-project")

		expect(new Set(result.findings.map((finding) => finding.ruleId))).toEqual(
			new Set(builtInRules.map((rule) => rule.id)),
		)
	})

	test("the vulnerable fixture gives exactly the expected findings", async () => {
		const { result } = await analyzeFixture("plain-project")

		expect(
			result.findings
				.map(({ location, ruleId, severity }) => `${location.line} ${ruleId} ${severity}`)
				.sort((left, right) => Number.parseInt(left) - Number.parseInt(right)),
		).toEqual([
			"19 tx-origin-auth high",
			"20 unchecked-low-level-call high",
			"20 external-call-before-state-update medium",
			"25 missing-access-control medium",
			"26 unchecked-low-level-call high",
			"29 missing-access-control medium",
			"30 delegatecall-usage high",
			"30 unchecked-low-level-call high",
			"33 missing-access-control medium",
			"34 selfdestruct-usage critical",
			"38 weak-randomness medium",
			"42 unbounded-storage-loop medium",
			"47 missing-access-control medium",
		])
	})

	test("the safe contract stays quiet", async () => {
		const { result } = await analyzeFixture("plain-project", {
			targetPath: fixturePath("plain-project", "contracts", "SafeVault.sol"),
		})

		expect(result.findings).toEqual([])
	})

	test("every contract in the typical project stays quiet", async () => {
		const { result } = await analyzeFixture("typical-project")

		expect(result.complete).toBe(true)
		expect(result.entryFiles.length).toBeGreaterThanOrEqual(5)
		expect(
			result.findings.map(({ location, ruleId, functionName }) => [
				location.relativePath,
				functionName,
				ruleId,
			]),
		).toEqual([])
	})
})

table("external-call-before-state-update", [
	[
		"a compound write after the call",
		`contract T { ${LEDGER}\nfunction f() external {\n(bool ok, ) = msg.sender.call("");\nrequire(ok);\nbalances[msg.sender] -= 1; } }`,
		["3"],
	],
	[
		"a comment or string that mentions a call",
		`contract T { ${LEDGER}\nfunction f() external { // x.call("") first\nstring memory s = ".call(";\nbalances[msg.sender] += bytes(s).length; } }`,
		[],
	],
	[
		"a comparison is not a write",
		`contract T { ${OWNER}\nfunction f(address t) external { (bool ok, ) = t.call("");\nrequire(ok); require(owner == msg.sender); } }`,
		[],
	],
	[
		"a nested mapping",
		`contract T { mapping(address => mapping(address => uint256)) allowed;\nfunction f(address a) external {\n(bool ok, ) = a.call(""); require(ok);\nallowed[a][msg.sender] = 0; } }`,
		["3"],
	],
	[
		"a storage pointer",
		`contract T { struct P { uint256 amount; } mapping(uint256 => P) positions;\nfunction f(uint256 id) external { P storage p = positions[id];\n(bool ok, ) = msg.sender.call(""); require(ok);\np.amount = 0; } }`,
		["3"],
	],
	[
		"an inherited mapping",
		`contract B { ${LEDGER} }\ncontract T is B { function f() external {\n(bool ok, ) = msg.sender.call(""); require(ok);\nbalances[msg.sender] = 0; } }`,
		["3"],
	],
	[
		"the result stored straight into state",
		`contract T { bool done;\nfunction f() external {\n(done, ) = msg.sender.call(""); } }`,
		["3"],
	],
	[
		"a write before the call",
		`contract T { ${LEDGER}\nfunction f() external { balances[msg.sender] = 0;\n(bool ok, ) = msg.sender.call(""); require(ok); } }`,
		[],
	],
	[
		"a nonReentrant function",
		`contract T { ${LEDGER} bool busy; modifier nonReentrant() { _enter(); _; busy = false; } function _enter() private { busy = true; }\nfunction f() external nonReentrant { (bool ok, ) = msg.sender.call(""); require(ok);\nbalances[msg.sender] = 0; } }`,
		[],
	],
	[
		"send and staticcall",
		`contract T { ${LEDGER}\nfunction f(address payable a) external { (bool ok, ) = a.staticcall(""); require(ok); require(a.send(1));\nbalances[msg.sender] = 0; } }`,
		[],
	],
	[
		"a local that shadows a state variable",
		`contract T { uint256 n;\nfunction f() external { (bool ok, ) = msg.sender.call(""); require(ok);\nuint256 n = 1; n = 2; } }`,
		[],
	],
	[
		"the old call.value form",
		`contract T { ${LEDGER}\nfunction f() public {\nrequire(msg.sender.call.value(1)(""));\nbalances[msg.sender] = 0; } }`,
		["3"],
	],
])

table("unchecked-low-level-call", [
	[
		"a result that is thrown away",
		`contract T { function f(address a) external {\na.call("");\n} }`,
		["2"],
	],
	[
		"a result that is stored but never read",
		`contract T { function f(address a) external {\n(bool ok, ) = a.call("");\n} }`,
		["2"],
	],
	[
		"a bare name is not a check",
		`contract T { function f(address a) external {\n(bool ok, ) = a.call("");\nok; } }`,
		["2"],
	],
	[
		"a skipped success slot",
		`contract T { function f(address a) external returns (bytes memory) {\n(, bytes memory d) = a.call("");\nreturn d; } }`,
		["2"],
	],
	[
		"send stored but not read",
		"contract T { function f(address payable a) external {\nbool ok = a.send(1);\n} }",
		["2"],
	],
	[
		"handled results",
		`contract T { function f(address payable a) external returns (bool, bytes memory) {\n(bool s, ) = a.call(""); require(s);\nif (!a.send(1)) revert();\nbool t;\n(t, ) = a.call(""); assert(t);\nreturn a.call(""); } }`,
		[],
	],
	[
		"transfer reverts by itself, and other contracts may have a transfer or send",
		"contract T { function f(address payable a, address t) external {\na.transfer(1);\nIERC20(t).transfer(a, 1);\nIMail(t).send(a, 1); transfer(a); } function transfer(address) internal {} }",
		[],
	],
])

table("missing-access-control", [
	[
		"a setter",
		"contract T { uint256 fee;\nfunction setFee(uint256 f) external { fee = f; } }",
		["2"],
	],
	[
		"whenNotPaused does not limit the caller",
		"contract T { uint256 fee; modifier whenNotPaused() { _; }\nfunction setFee(uint256 f) external whenNotPaused { fee = f; } }",
		["2"],
	],
	[
		"a check that blocks the owner instead",
		`contract T { ${OWNER} uint256 fee;\nfunction setFee(uint256 f) external { require(msg.sender != owner); fee = f; } }`,
		["2"],
	],
	[
		"an owner branch that protects nothing",
		`contract T { ${OWNER} uint256 fee; uint256 n;\nfunction setFee(uint256 f) external { if (msg.sender == owner) { n++; } fee = f; } }`,
		["2"],
	],
	[
		"checks against a parameter, zero or tx.origin",
		"contract T { uint256 fee;\nfunction a(uint256 f, address o) external { require(msg.sender == o); fee = f; }\nfunction b(uint256 f) external { require(msg.sender != address(0)); fee = f; }\nfunction c(uint256 f) external { require(msg.sender == tx.origin); fee = f; } }",
		["2", "3", "4"],
	],
	[
		"a negated lookup only blocks some callers",
		"contract T { uint256 fee; mapping(address => bool) blocked;\nfunction setFee(uint256 f) external { require(!blocked[msg.sender]); fee = f; } }",
		["2"],
	],
	[
		"one side of an or that is not a check",
		`contract T { ${OWNER} uint256 fee; bool open;\nfunction setFee(uint256 f) external { require(msg.sender == owner || open); fee = f; } }`,
		["2"],
	],
	[
		"real checks in many forms",
		`contract T { ${OWNER} uint256 fee; address keeper; mapping(address => bool) isAdmin; mapping(address => uint256) wards; error No();
modifier onlyOwner() { require(msg.sender == owner); _; }
function _msgSender() internal view returns (address) { return msg.sender; }
function _checkOwner() internal view { if (msg.sender != owner) revert No(); }
function a(uint256 f) external onlyOwner { fee = f; }
function b(uint256 f) external { if (msg.sender != keeper) revert No(); fee = f; }
function c(uint256 f) external { _checkOwner(); fee = f; }
function d(uint256 f) external { require(_msgSender() == owner); fee = f; }
function e(uint256 f) external { require(isAdmin[msg.sender], "no"); fee = f; }
function g(uint256 f) external { require(wards[msg.sender] == 1); fee = f; }
function h(uint256 f) external { require(msg.sender == owner || isAdmin[msg.sender]); fee = f; }
function i(uint256 f) external { bool ok = msg.sender == owner; require(ok); fee = f; }
function j(uint256 f) external { if (msg.sender == owner) { fee = f; } else { revert No(); } }
function k(uint256 f) external { if (msg.sender == owner) { fee = f; } } }`,
		[],
	],
	[
		"a modifier whose body checks nothing, whatever its name",
		"contract T { uint256 fee; modifier onlyOwner() { _; }\nfunction setFee(uint256 f) external onlyOwner { fee = f; } }",
		["2"],
	],
	[
		"a modifier from a base that was not found",
		"contract T is Missing { uint256 fee;\nfunction setFee(uint256 f) external onlyOwner { fee = f; } }",
		[],
	],
	[
		"an inherited setter target",
		"contract Ownable { address owner; }\ncontract T is Ownable {\nfunction setOwner(address o) external { owner = o; } }",
		["3"],
	],
	[
		"taking ownership",
		"contract T { address owner;\nfunction claim() external { owner = msg.sender; } }",
		["2"],
	],
	[
		"paying the caller or pulling from the caller",
		`${TOKEN} contract T { IERC20 token; ${LEDGER} uint256 total;\nfunction deposit(uint256 a) external { token.transferFrom(msg.sender, address(this), a); balances[msg.sender] += a; total += a; }\nfunction withdraw(uint256 a) external { balances[msg.sender] -= a; total -= a; payable(msg.sender).transfer(a); }\nfunction claim() external { uint256 a = balances[msg.sender]; balances[msg.sender] = 0; token.transfer(msg.sender, a); }\nfunction depositFor(address to, uint256 a) external { token.transferFrom(msg.sender, address(this), a); balances[to] += a; }\nfunction withdrawTo(address to, uint256 a) external { balances[msg.sender] -= a; token.transfer(to, a); } }`,
		[],
	],
	[
		"sending or pulling funds for anyone",
		`${TOKEN} contract T {\nfunction sweep(address t, address to) external { IERC20(t).transfer(to, 1); }\nfunction pull(IERC20 t, address from) external { t.transferFrom(from, address(this), 1); }\nfunction grab(IERC20 t, address from, address to) external { SafeERC20.safeTransferFrom(t, from, to, 1); }\nfunction pay(address payable to) external { to.transfer(1); }\nfunction drain(address to) external { (bool ok, ) = to.call{value: 1}(""); require(ok); } }`,
		["2", "3", "4", "5", "6"],
	],
	[
		"moving another account's balance",
		`contract T { ${LEDGER}\nfunction move(address from, address to, uint256 a) external { balances[from] -= a; balances[to] += a; }\nfunction setBalance(address who, uint256 a) external { balances[who] = a; } }`,
		["2", "3"],
	],
	[
		"a wrapper around an internal function",
		`contract B { ${LEDGER} function _mint(address to, uint256 a) internal { balances[to] += a; } }\ncontract T is B { ${OWNER} modifier onlyOwner() { require(msg.sender == owner); _; }\nfunction mint(address to, uint256 a) external { _mint(to, a); }\nfunction safeMint(address to, uint256 a) external onlyOwner { _mint(to, a); }\nfunction mintToSelf(uint256 a) external { _mint(msg.sender, a); } }`,
		["3", "5"],
	],
	[
		"an upgrade protected by its hook, and one that is not",
		`contract U { ${OWNER} address impl; modifier onlyOwner() { require(msg.sender == owner); _; } function _set(address i) internal { impl = i; } }\ncontract A is U {\nfunction upgradeTo(address i) external { _authorize(i); _set(i); } function _authorize(address) internal onlyOwner {} }\ncontract B is U {\nfunction upgradeTo(address i) external { _authorize(i); _set(i); } function _authorize(address) internal {} }`,
		["5"],
	],
	[
		"an ERC-721 style check that only runs for real callers",
		`contract T { ${LEDGER} function _check(address auth, uint256 id) internal view { require(auth == ownerOf[id]); } mapping(uint256 => address) ownerOf;\nfunction _update(address to, uint256 id, address auth) internal { if (auth != address(0)) { _checkAuth(auth, id); } balances[to] += 1; ownerOf[id] = to; }\nfunction move(address to, uint256 id) external { _update(to, id, msg.sender); }\nfunction mint(address to, uint256 id) external { _update(to, id, address(0)); } }`,
		["4"],
	],
	[
		"internal functions that call each other",
		"contract T { uint256 n; function a(uint256 x) internal { b(x); } function b(uint256 x) internal { a(x); n += 1; }\nfunction run() external { a(1); } }",
		[],
	],
	[
		"a hidden mint in a base that was not found is only a hint",
		"contract T is Missing {\nfunction mint(address to, uint256 a) external { _mint(to, a); }\nfunction burn(uint256 a) external { _burn(msg.sender, a); } }",
		["2:low"],
	],
	[
		"libraries, views, constructors, fallback and open bookkeeping",
		"library L { function set(address[] storage a, address b) external { a.push(b); } }\ncontract T { uint256 last; uint256 reserve; constructor(uint256 x) { last = x; } receive() external payable { last = 1; }\nfunction sync() external { reserve = address(this).balance; last = block.timestamp; }\nfunction get(uint256 x) external view returns (uint256) { return x + last; } }",
		[],
	],
	[
		"a signature or proof that is not compared with anything stored",
		`contract T { uint256 fee; address owner; mapping(bytes32 => bool) used;
function a(uint256 f, bytes32 h, uint8 v, bytes32 r, bytes32 s) external { ecrecover(h, v, r, s); fee = f; }
function b(uint256 f, bytes32 h, uint8 v, bytes32 r, bytes32 s) external { address x = ecrecover(h, v, r, s); used[h] = x != owner; fee = f; }
function c(uint256 f, bytes32 h, uint8 v, bytes32 r, bytes32 s) external { require(ecrecover(h, v, r, s) != address(0)); fee = f; }
function d(uint256 f, bytes32 h, uint8 v, bytes32 r, bytes32 s, address who) external { require(ecrecover(h, v, r, s) == who); fee = f; }
function e(uint256 f, bytes32 h, uint8 v, bytes32 r, bytes32 s) external { require(ecrecover(h, v, r, s) == msg.sender); fee = f; }
function g(uint256 f, bytes32 h, bytes calldata s) external { if (f > 1) { require(ECDSA.recover(h, s) == owner); } fee = f; }
function i(uint256 f, bytes32[] calldata p, bytes32 root) external { require(MerkleProof.verify(p, root, keccak256(abi.encode(f)))); fee = f; }
function j(uint256 f, bytes32[] calldata p) external { MerkleProof.verify(p, 0, 0); fee = f; } }`,
		["2", "3", "4", "5", "6", "7", "8", "9"],
	],
	[
		"signatures and proofs that do limit the call",
		`contract T { uint256 fee; address owner; bytes32 root; IVerifier verifier; bytes4 constant MAGIC = 0x1626ba7e; mapping(address => bool) isSigner; mapping(address => uint256) nonces; mapping(address => mapping(address => uint256)) allowance;
function a(uint256 f, bytes32 h, uint8 v, bytes32 r, bytes32 s) external { require(ecrecover(h, v, r, s) == owner); fee = f; }
function b(uint256 f, bytes32 h, uint8 v, bytes32 r, bytes32 s) external { address x = ecrecover(h, v, r, s); if (x != owner) revert(); fee = f; }
function c(uint256 f, bytes32 h, bytes calldata s) external { require(isSigner[ECDSA.recover(h, s)]); fee = f; }
function d(uint256 f, bytes32 h, bytes calldata s) external { (address x, , ) = ECDSA.tryRecover(h, s); require(x == owner); fee = f; }
function e(uint256 f, bytes32[] calldata p) external { require(MerkleProof.verify(p, root, keccak256(abi.encode(msg.sender, f)))); fee = f; }
function g(uint256 f, bytes calldata p) external { if (!verifier.verifyProof(p)) revert(); fee = f; }
function h(uint256 f, bytes32 w, bytes calldata s) external { require(IERC1271(owner).isValidSignature(w, s) == MAGIC); fee = f; }
function _ok(bytes32 w, bytes calldata s) internal view returns (bool) { return ECDSA.recover(w, s) == owner; }
function i(uint256 f, bytes32 w, bytes calldata s) external { require(_ok(w, s)); fee = f; }
function permit(address o, address to, uint256 x, uint8 v, bytes32 r, bytes32 s) external { address who = ecrecover(keccak256(abi.encode(o, nonces[o]++)), v, r, s); require(who != address(0) && who == o); allowance[o][to] = x; }
function _check(address o, bytes32 w, bytes memory s) internal view { if (!SignatureChecker.isValidSignatureNow(o, w, s)) revert(); }
function permit2(address o, address to, uint256 x, bytes32 w, bytes memory s) external { _check(o, w, s); allowance[o][to] = x; } }`,
		[],
	],
	[
		"a fixed check, a stored switch or a call's result in assembly checks nobody",
		"contract T { address owner; uint256 fee; bool paused; modifier onlyInitializing() { require(true); _; } receive() external payable {}\nfunction a(address o) external onlyInitializing { owner = o; }\nfunction b(uint256 f) external { assembly { if sload(paused.slot) { revert(0, 0) } log1(0, 0, caller()) } fee = f; }\nfunction c() external { assembly { if iszero(call(gas(), caller(), selfbalance(), 0, 0, 0, 0)) { revert(0, 0) } } }\nfunction d(uint256 f) external { assembly { let s := caller() if iszero(eq(s, sload(owner.slot))) { revert(0, 0) } } fee = f; } }",
		["2:medium", "3:medium", "4:medium"],
	],
	[
		"a count for the caller says nothing about who calls, and plural names",
		"contract T { mapping(bytes32 => uint256) limits; mapping(address => uint256) calls; mapping(uint256 => uint256) prices;\nfunction a(bytes32 k, uint256 v) external { calls[msg.sender]++; limits[k] = v; }\nfunction b(uint256 id, uint256 p) external { prices[id] = p; } }",
		["2:medium", "3:medium"],
	],
	[
		"rights given to another address, and an answer from another contract that is dropped",
		"interface IV { function validateCaller(bool ok) external view returns (bool); }\ncontract T { address boss; IV v; uint256 fee; mapping(bytes32 => mapping(address => bool)) _has; struct R { mapping(address => bool) members; } mapping(bytes32 => R) _r; mapping(address => bool) member;\nfunction a(bytes32 r, address who) external { _has[r][who] = true; }\nfunction b(bytes32 r, address who) external { _r[r].members[who] = true; }\nfunction c(uint256 f) external { v.validateCaller(msg.sender == boss); fee = f; }\nfunction join() external { member[msg.sender] = true; } }",
		["3:medium", "4:medium", "5:medium"],
	],
	[
		"a pushed entry built for the caller",
		"contract T { struct Plan { address owner; uint256 price; } Plan[] plans; uint256[] prices;\nfunction create(uint256 p) external { plans.push(Plan(msg.sender, p)); }\nfunction add(uint256 p) external { prices.push(p); } }",
		["3:low"],
	],
	[
		"mint and burn of a missing standard token, and approvals for items that only exist",
		'import "@openzeppelin/contracts/token/ERC20/ERC20.sol";\ncontract T is ERC20 { mapping(uint256 => address) public ownerOf; mapping(uint256 => address) public getApproved;\nfunction mint(address to, uint256 a) external { _mint(to, a); }\nfunction burnFrom(address who, uint256 a) external { _burn(who, a); }\nfunction approve(address s, uint256 id) external { require(ownerOf[id] != address(0)); getApproved[id] = s; }\nfunction burn(uint256 a) external { _burn(msg.sender, a); } }',
		["3:medium", "4:medium", "5:medium"],
	],
	[
		"taking back any staked item",
		"interface IERC721 { function transferFrom(address, address, uint256) external; }\ncontract T { IERC721 nft; mapping(uint256 => address) public ownerOf;\nfunction stake(uint256 id) external { ownerOf[id] = msg.sender; nft.transferFrom(msg.sender, address(this), id); }\nfunction unstake(uint256 id) external { require(ownerOf[id] != address(0)); delete ownerOf[id]; nft.transferFrom(address(this), msg.sender, id); } }",
		["4:medium"],
	],
	[
		"one of the results of a helper that returns several",
		"contract T { mapping(address => bool) adm; mapping(address => uint256) lvl; uint256 fee;\nfunction _get(address w) private view returns (bool, uint256) { return (adm[w], lvl[w]); }\nfunction f(uint256 x) external { (bool a, ) = _get(msg.sender); require(a); fee = x; }\nfunction g(uint256 x, address w) external { (bool a, ) = _get(w); require(a); fee = x; } }",
		["4:medium"],
	],
	[
		"a role check that lets anyone in for a role made public, and a named check that checks nothing",
		"contract T { uint64 constant PUBLIC_ROLE = type(uint64).max; mapping(uint64 => mapping(address => uint48)) since; mapping(uint64 => uint64) required; uint256 fee; bool open;\nfunction hasRole(uint64 role, address account) public view returns (bool, uint32) { if (role == PUBLIC_ROLE) { return (true, 0); } return (since[role][account] != 0, 0); }\nfunction f(uint256 x) external { (bool ok, ) = hasRole(required[1], msg.sender); require(ok); fee = x; }\nfunction _onlyAuth(address a) internal view returns (bool) { if (a == address(0)) { return false; } return open; }\nfunction g(uint256 x) external { require(_onlyAuth(msg.sender)); fee = x; } }",
		["5:medium"],
	],
	[
		"a check eight helpers deep",
		"contract T { address owner; uint256 fee; function a1() internal view returns (bool) { return a2(); } function a2() internal view returns (bool) { return a3(); } function a3() internal view returns (bool) { return a4(); } function a4() internal view returns (bool) { return a5(); } function a5() internal view returns (bool) { return a6(); } function a6() internal view returns (bool) { return a7(); } function a7() internal view returns (bool) { return a8(); } function a8() internal view returns (bool) { return msg.sender == owner; }\nfunction f(uint256 x) external { require(a1()); fee = x; }\nfunction g(uint256 x) external { require(a2() || x > 0); fee = x; } }",
		["3:medium"],
	],
	[
		"a swap that keeps the balances of the contract above its stored reserves",
		"interface IERC20 { function transfer(address, uint256) external returns (bool); function balanceOf(address) external view returns (uint256); }\ncontract T { IERC20 a; IERC20 b; uint256 ra; uint256 rb;\nfunction swap(uint256 oa, address to) external { require(a.transfer(to, oa)); uint256 x = a.balanceOf(address(this)); uint256 y = b.balanceOf(address(this)); require(x * y >= ra * rb); ra = x; rb = y; }\nfunction swap2(uint256 oa, uint256 extra, address to) external { require(a.transfer(to, oa)); uint256 x = a.balanceOf(address(this)); uint256 y = b.balanceOf(address(this)); require((x + extra) * y >= ra * rb); ra = x; rb = y; } }",
		["4:medium"],
	],
	[
		"a check in a loop that an earlier check makes run",
		"contract T { mapping(address => bool) isSigner; uint256 threshold; uint256 fee;\nfunction f(uint256 x, uint8[] calldata v, bytes32[] calldata r, bytes32[] calldata s) external { require(v.length >= threshold); bytes32 h = keccak256(abi.encode(x)); for (uint256 i; i < v.length; i++) { require(isSigner[ecrecover(h, v[i], r[i], s[i])]); } fee = x; }\nfunction g(uint256 x, uint8[] calldata v, bytes32[] calldata r, bytes32[] calldata s) external { if (v.length < threshold) { revert(); } bytes32 h = keccak256(abi.encode(x)); for (uint256 i = 0; i < v.length; i++) { require(isSigner[ecrecover(h, v[i], r[i], s[i])]); } fee = x; }\nfunction k(uint256 x, uint8[] calldata v, bytes32[] calldata r, bytes32[] calldata s) external { require(v.length >= 0); bytes32 h = keccak256(abi.encode(x)); for (uint256 i; i < v.length; i++) { require(isSigner[ecrecover(h, v[i], r[i], s[i])]); } fee = x; } }",
		["4:low"],
	],
	[
		"a check passed to a helper that only joins what it is given",
		"contract T { mapping(address => mapping(address => uint256)) can; mapping(address => uint256) dai;\nfunction either(bool x, bool y) internal pure returns (bool z) { assembly { z := or(x, y) } }\nfunction wish(address bit, address usr) internal view returns (bool) { return either(bit == usr, can[bit][usr] == 1); }\nfunction move(address src, address dst, uint256 rad) external { require(wish(src, msg.sender)); dai[src] -= rad; dai[dst] += rad; }\nfunction move2(address src, address dst, uint256 rad) external { require(either(src == dst, can[src][dst] == 1)); dai[src] -= rad; dai[dst] += rad; } }",
		["5:medium"],
	],
	[
		"an allowance of the caller kept in a transient slot that SlotDerivation derives",
		"library SlotDerivation { function deriveMapping(bytes32 slot, address key) internal pure returns (bytes32 r) { assembly { mstore(0, key) mstore(32, slot) r := keccak256(0, 64) } } }\nlibrary TransientSlot { type Uint256Slot is bytes32; function asUint256(bytes32 s) internal pure returns (Uint256Slot) { return Uint256Slot.wrap(s); } function tload(Uint256Slot s) internal view returns (uint256 v) { assembly { v := tload(s) } } }\ncontract T { using SlotDerivation for bytes32; using TransientSlot for bytes32; using TransientSlot for TransientSlot.Uint256Slot; bytes32 constant SLOT = bytes32(uint256(1)); mapping(address => uint256) bal; mapping(address => mapping(address => uint256)) allowed;\nfunction _temp(address o, address s) private view returns (uint256) { return SLOT.deriveMapping(o).deriveMapping(s).asUint256().tload(); }\nfunction f(address from, uint256 v) external { if (_temp(from, msg.sender) != type(uint256).max) { allowed[from][msg.sender] -= v; } bal[from] -= v; bal[msg.sender] += v; }\nfunction g(address from, uint256 v) external { if (_temp(from, from) != type(uint256).max) { allowed[from][msg.sender] -= v; } bal[from] -= v; bal[msg.sender] += v; } }",
		["6:medium"],
	],
	[
		"an allowance of the caller that is worked out in a way not read here",
		"contract T { mapping(address => uint256) bal; mapping(address => mapping(address => uint256)) allowed;\nfunction allowance(address o, address s) public view returns (uint256) { uint256 a = allowed[o][s]; return a > 1e30 ? type(uint256).max : a; }\nfunction f(address from, uint256 v) external { if (allowance(from, msg.sender) != type(uint256).max) { allowed[from][msg.sender] -= v; } bal[from] -= v; bal[msg.sender] += v; }\nfunction g(address from, uint256 v) external { if (allowance(from, address(this)) != type(uint256).max) { allowed[from][msg.sender] -= v; } bal[from] -= v; bal[msg.sender] += v; } }",
		["4:medium"],
	],
	[
		"a callback that is told who calls and has to give a fixed answer",
		'contract T { bytes32 constant RETURN_VALUE = keccak256("ERC3156FlashBorrower.onFlashLoan"); mapping(address => uint256) balanceOf;\nfunction flashLoan(IBorrower r, uint256 v) external { balanceOf[address(r)] += v; if (r.onFlashLoan(msg.sender, v) != RETURN_VALUE) { revert(); } balanceOf[address(r)] -= v + 1; }\nfunction untold(IBorrower r, uint256 v) external { balanceOf[address(r)] += v; if (r.onFlashLoan(address(this), v) != RETURN_VALUE) { revert(); } balanceOf[address(r)] -= v + 1; } }\ninterface IBorrower { function onFlashLoan(address, uint256) external returns (bytes32); }',
		["3:medium"],
	],
	[
		"an operation that is ready, read through a helper that returns its state",
		"contract T { enum State { Unset, Ready } mapping(bytes32 => uint256) private _timestamps;\nfunction _state(bytes32 id) internal view returns (State) { uint256 t = _timestamps[id]; if (t == 0) { return State.Unset; } return State.Ready; }\nfunction execute(address target, bytes calldata data) external { bytes32 id = keccak256(abi.encode(target, data)); require(_state(id) == State.Ready); _timestamps[id] = 1; (bool ok, ) = target.call(data); require(ok); }\nfunction execute2(address target, bytes calldata data) external { bytes32 id = keccak256(abi.encode(data)); require(_state(id) == State.Ready); (bool ok, ) = target.call(data); require(ok); } }",
		["4:medium"],
	],
	[
		"the record of a queued operation, cleared when it runs",
		"contract T { mapping(bytes32 => bool) queued;\nfunction exec(address t, bytes calldata d) external { bytes32 h = keccak256(abi.encode(t, d)); require(queued[h]); delete queued[h]; (bool s, ) = t.call(d); require(s); }\nfunction exec2(address t, bytes calldata d, bytes32 other) external { bytes32 h = keccak256(abi.encode(t, d)); require(queued[h]); delete queued[other]; (bool s, ) = t.call(d); require(s); } }",
		["3:low"],
	],
	[
		"an operation that the caller scheduled",
		"contract T { struct S { uint48 timepoint; } mapping(bytes32 => S) schedules; uint256 fee;\nfunction f(uint256 x) external { require(schedules[keccak256(abi.encode(msg.sender, msg.data))].timepoint != 0); fee = x; }\nfunction g(uint256 x) external { require(schedules[keccak256(abi.encode(msg.data))].timepoint != 0); fee = x; } }",
		["3:medium"],
	],
	[
		"a _msgSender that takes the sender from the calldata without asking who sent it",
		"contract T { address owner = msg.sender; uint256 fee;\nfunction _msgSender() internal pure returns (address s) { assembly { s := shr(96, calldataload(sub(calldatasize(), 20))) } }\nfunction setFee(uint256 f) external { require(_msgSender() == owner); fee = f; } }\ncontract U { address owner = msg.sender; uint256 fee; address forwarder;\nfunction _msgSender() internal view returns (address s) { if (msg.sender == forwarder) { assembly { s := shr(96, calldataload(sub(calldatasize(), 20))) } } else { s = msg.sender; } }\nfunction setFee(uint256 f) external { require(_msgSender() == owner); fee = f; } }",
		["3:medium"],
	],
	[
		"the facets of a diamond",
		"contract T { struct F { address facetAddress; uint96 position; } mapping(bytes4 => address) facets; mapping(bytes4 => F) selectorToFacet;\nfunction cut(bytes4 s, address f) external { facets[s] = f; }\nfunction cut2(bytes4 s, address f) external { selectorToFacet[s].facetAddress = f; } }",
		["2:medium", "3:medium"],
	],
	[
		"the funds of a record the caller picks, and a reward from a record that stays",
		"contract T { struct O { address maker; uint256 amt; } mapping(uint256 => O) orders; mapping(uint256 => uint256) reward; receive() external payable {}\nfunction cancel(uint256 id) external { uint256 a = orders[id].amt; delete orders[id]; payable(msg.sender).transfer(a); }\nfunction poke(uint256 pool) external { payable(msg.sender).transfer(reward[pool]); } }",
		["2:medium", "3:low"],
	],
	[
		"the caller's own record, reduced after the call",
		'contract T { mapping(address => uint256) acc;\nfunction collect(uint256 am) external { require(am <= acc[msg.sender]); (bool ok, ) = msg.sender.call{value: am}(""); if (ok) { acc[msg.sender] -= am; } } }',
		[],
	],
	[
		"a loop that checks the caller before it can leave",
		"contract T { address owner; address admin;\nfunction a(uint256[] calldata ids, address o) external { for (uint256 i; i < ids.length; i++) { require(msg.sender == admin); owner = o; if (ids[i] == 0) { break; } } }\nfunction b(uint256[] calldata ids, address o) external { for (uint256 i; i < ids.length; i++) { owner = o; if (ids[i] == 0) { break; } require(msg.sender == admin); } } }",
		["3:medium"],
	],
	[
		"a helper that returns the owner of a registry the caller picks",
		"interface IReg { function owner() external view returns (address); }\ncontract T { IReg reg; receive() external payable {} function _o(IReg r) internal view returns (address) { return r.owner(); } function _s() internal view returns (address) { return reg.owner(); }\nfunction take(IReg r, address payable to) external { require(_o(r) == msg.sender); to.transfer(address(this).balance); }\nfunction take2(address payable to) external { require(_s() == msg.sender); to.transfer(address(this).balance); } }",
		["3:medium"],
	],
	[
		"assembly that passes on the caller's payment, or takes from the caller's own record",
		"contract T { mapping(address => uint256) b;\nfunction fwd(address to) external payable { assembly { if iszero(call(gas(), to, callvalue(), 0, 0, 0, 0)) { revert(0, 0) } } }\nfunction w(uint256 a) external { assembly { mstore(0, caller()) mstore(32, b.slot) let s := keccak256(0, 64) let v := sload(s) if lt(v, a) { revert(0, 0) } sstore(s, sub(v, a)) if iszero(call(gas(), caller(), a, 0, 0, 0, 0)) { revert(0, 0) } } } }",
		[],
	],
	[
		"a payment of 1 wei for the whole balance",
		"contract T { receive() external payable {}\nfunction take() external payable { require(msg.value >= 1 wei); payable(msg.sender).transfer(address(this).balance); } }",
		["2:medium"],
	],
	[
		"a fee that does not cover an amount the caller picks",
		`${TOKEN}\ncontract T { IERC20 t; uint256 fee;\nfunction claim(address to, uint256 amt) external payable { require(msg.value == fee); require(t.transfer(to, amt)); } }`,
		["3:medium"],
	],
	[
		"tokens taken from the caller that do not cover an amount the caller picks",
		`${TOKEN}\ncontract T { IERC20 a; IERC20 b;\nfunction redeem(uint256 burn, uint256 out, address to) external { require(a.transferFrom(msg.sender, address(this), burn)); require(b.transfer(to, out)); } }`,
		["3:medium"],
	],
	[
		"a fee that does not buy the right to pick a setting",
		"contract T { uint256 price;\nfunction setPrice(uint256 p) external payable { require(msg.value >= 1 wei); price = p; } }",
		["2:medium"],
	],
	[
		"an amount that is made of what the caller pays",
		`${TOKEN}\ncontract T { IERC20 a; IERC20 b; uint256 rate; mapping(address => uint256) bal;\nfunction swap(uint256 x, address to) external { require(a.transferFrom(msg.sender, address(this), x)); require(b.transfer(to, x * rate)); }\nfunction exit(uint256 x, address payable to) external { bal[msg.sender] -= x; to.transfer(x); } }`,
		[],
	],
	[
		"a prize that a draw decides after the caller paid to play, unless the winner picks the amount",
		"contract T { uint256 last;\nfunction roulette() external payable { require(msg.value == 10 ether); require(block.timestamp != last); last = block.timestamp; if (block.timestamp % 15 == 0) { payable(msg.sender).transfer(address(this).balance); } }\nfunction play(uint256 amt) external payable { require(msg.value == 1 ether); if (uint256(keccak256(abi.encodePacked(block.prevrandao))) % 2 == 0) { payable(msg.sender).transfer(amt); } } }",
		["3:medium"],
	],
	[
		"the whole balance sent only when it is less than what the caller is owed",
		"interface IERC20 { function transfer(address, uint256) external returns (bool); function balanceOf(address) external view returns (uint256); }\ncontract T { IERC20 t; mapping(address => uint256) stake; mapping(address => uint256) debt;\nfunction harvest() external { uint256 owed = stake[msg.sender] * 2 - debt[msg.sender]; debt[msg.sender] = stake[msg.sender] * 2; uint256 b = t.balanceOf(address(this)); if (owed > b) { t.transfer(msg.sender, b); } else { t.transfer(msg.sender, owed); } } }",
		[],
	],
	[
		"a payout to a stored address of an amount that it pays again, or that the caller picks, but not a sweep of the balance",
		"contract T { address owner = msg.sender; uint256 collected; receive() external payable {}\nfunction payFees() external { payable(owner).transfer(collected); }\nfunction pay(uint256 a) external { payable(owner).transfer(a); }\nfunction sweep() external { payable(owner).transfer(address(this).balance); payable(owner).transfer(1); } }",
		["2:low", "3:low"],
	],
	[
		"a payout to an immutable address behind a lock that is set back",
		"contract T { address immutable feeTo = msg.sender; uint256 pending; uint256 unlocked = 1; modifier lock() { require(unlocked == 1); unlocked = 0; _; unlocked = 1; }\nfunction skim() external lock { payable(feeTo).transfer(pending); } }",
		["2:low"],
	],
	[
		"a batch whose values have to add up to what the caller pays",
		"contract T { struct R { address to; uint256 value; }\nfunction batch(R[] calldata rs) external payable { uint256 total; for (uint256 i; i < rs.length; ++i) { total += rs[i].value; payable(rs[i].to).transfer(rs[i].value); } require(total == msg.value); } }",
		[],
	],
	[
		"a payout to a stored address that the function records",
		"contract T { address owner = msg.sender; uint256 fees; uint256 released; receive() external payable {}\nfunction collect() external { uint256 f = fees; fees = 0; payable(owner).transfer(f); }\nfunction release() external { uint256 a = address(this).balance / 10; released += a; payable(owner).transfer(a); } }",
		[],
	],
])

table("unbounded-storage-loop", [
	[
		"a fixed number of rounds",
		"contract T { uint256 n;\nfunction f() external { for (uint256 i; i < 3; i++) { n += i; } } }",
		[],
	],
	[
		"a stored array",
		"contract T { address[] list; uint256 n;\nfunction f() external {\nfor (uint256 i; i < list.length; i++) { n++; } } }",
		["3:medium"],
	],
	[
		"a stored array read into a local first",
		"contract T { address[] list; uint256 n;\nfunction f() external { uint256 end = list.length;\nfor (uint256 i; i < end; i++) { n++; } } }",
		["3"],
	],
	[
		"the same in a view is only low",
		"contract T { address[] list;\nfunction f() external view returns (uint256 n) {\nfor (uint256 i; i < list.length; i++) { n++; } } }",
		["3:low"],
	],
	[
		"a stored counter",
		"contract T { uint256 count; uint256 n;\nfunction f() external { uint256 i;\nwhile (i < count) { i++; n++; } } }",
		["3"],
	],
	[
		"constants, caller arrays and endless loops with a break",
		"contract T { uint256 constant MAX = 5; uint256 immutable cap; uint256 n;\nfunction f(uint256[] calldata ids) external { for (uint256 i; i < MAX; i++) { n++; } for (uint256 i; i < cap; i++) { n++; } for (uint256 i; i < ids.length; i++) { n++; } for (;;) { break; } } }",
		[],
	],
])

table("weak-randomness", [
	[
		"a direct modulo",
		"contract T { function f() external view returns (uint256) {\nreturn block.timestamp % 10; } }",
		["2"],
	],
	[
		"hash and modulo give one finding",
		"contract T { function f() external view returns (uint256) {\nreturn uint256(keccak256(abi.encodePacked(block.timestamp, block.prevrandao))) % 10; } }",
		["2"],
	],
	[
		"a variable named random",
		"contract T { uint256 seed; function f() external {\nuint256 random = block.timestamp;\nseed = block.number + random; } }",
		["2", "3"],
	],
	[
		"rand inside another word",
		"contract T { uint256 last; function setBrandDeadline() external { last = block.timestamp; } }",
		[],
	],
	[
		"deadlines and time rounding",
		"contract T { uint256 start; function drawWinner() external view returns (uint256) { require(block.timestamp >= start); return block.timestamp % 1 days; } }",
		[],
	],
	[
		"block values mixed or hashed in inline assembly",
		"contract T { function f() external view returns (uint256) { uint256 s; assembly { s := xor(timestamp(), prevrandao()) }\nreturn s % 6; }\nfunction g() external view returns (uint256) { uint256 h; assembly { mstore(0, timestamp()) h := keccak256(0, 32) }\nreturn h % 6; } }",
		["2", "4"],
	],
	[
		"a helper that returns block values, and one that reports them itself",
		"contract T { function _seed() internal view returns (bytes memory) { return abi.encode(block.timestamp, block.coinbase); }\nfunction _rand() internal view returns (uint256) { return uint256(keccak256(abi.encode(block.prevrandao))); }\nfunction f() external view returns (uint256) {\nreturn uint256(keccak256(_seed())) % 10; }\nfunction g() external view returns (uint256) { return _rand() % 10; } }",
		["2", "4"],
	],
	[
		"a random hash compared with a limit, shifted or kept, and xor kept in a variable",
		"contract T { uint256 s; function f() external view returns (bool) {\nreturn uint256(keccak256(abi.encode(block.prevrandao))) < type(uint256).max / 100; }\nfunction g() external view returns (uint256) {\nreturn uint256(blockhash(block.number - 1)) >> 255; }\nfunction h() external {\ns = uint256(keccak256(abi.encode(s, block.prevrandao))); }\nfunction k() external view returns (bool) { uint256 r = uint256(uint160(msg.sender)) ^ block.timestamp;\nreturn r & 7 == 0; } }",
		["2", "4", "6", "8"],
	],
	[
		"a time slot returned by a function named for it",
		"contract T { uint256 constant BUCKETS = 24; function slot() external view returns (uint256) { return block.timestamp % BUCKETS; }\nfunction hourBucket() external view returns (uint256) { return block.timestamp % 12; }\nfunction roll() external view returns (uint256) {\nreturn block.timestamp % 12; } }",
		["4"],
	],
])

table("delegatecall-usage", [
	[
		"a target the caller picks",
		"contract T { function f(address t, bytes calldata d) external {\n(bool ok, ) = t.delegatecall(d); require(ok); } }",
		["2:critical"],
	],
	[
		"the same behind an owner check",
		`contract T { ${OWNER} function f(address t, bytes calldata d) external { require(msg.sender == owner);\n(bool ok, ) = t.delegatecall(d); require(ok); } }`,
		["2:high"],
	],
	[
		"a stored target",
		"contract T { address impl; function f(bytes calldata d) external {\n(bool ok, ) = impl.delegatecall(d); require(ok); } }",
		["2:high"],
	],
	[
		"itself or a fixed address",
		"contract T { address immutable impl; function f(bytes calldata d) external {\n(bool a, ) = address(this).delegatecall(d); require(a);\n(bool b, ) = impl.delegatecall(d); require(b); } }",
		["2:low", "3:low"],
	],
	[
		"assembly in an internal function",
		"contract T { function f(address impl) internal { assembly {\nlet ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0) } } }",
		["2:medium"],
	],
	[
		"a modifier and a free function",
		`function g(address t) {\n(bool ok, ) = t.delegatecall(""); require(ok); }\ncontract T { modifier m(address t) {\n(bool ok, ) = t.delegatecall(""); require(ok); _; } }`,
		["2:medium", "4:medium"],
	],
])

table("selfdestruct-usage", [
	[
		"open and protected",
		`contract T { ${OWNER}\nfunction a() external {\nselfdestruct(payable(msg.sender)); }\nfunction b() external { require(msg.sender == owner);\nselfdestruct(payable(msg.sender)); } }`,
		["3:critical", "5:medium"],
	],
	[
		"assembly",
		"contract T { function a() external { assembly {\nselfdestruct(caller()) } } }",
		["2:critical"],
	],
])

table("tx-origin-auth", [
	[
		"a modifier",
		`contract T { ${OWNER} modifier m() {\nrequire(tx.origin == owner); _; } }`,
		["2:high"],
	],
	[
		"a check for smart wallets",
		"contract T { function f() external view {\nrequire(tx.origin == msg.sender); } }",
		["2:low"],
	],
	[
		"only logging it",
		"contract T { event E(address a); function f() external { emit E(tx.origin); } }",
		[],
	],
	[
		"an internal function that returns it, and a modifier that receives it",
		`contract T { ${OWNER} mapping(address => bool) ops; function _sender() internal view returns (address) { return tx.origin; } modifier by(address a) { require(a == owner); _; }\nfunction f() external view {\nrequire(_sender() == owner); }\nfunction g() external view {\nrequire(ops[_sender()]); }\nfunction h() external view\nby(tx.origin) {} }`,
		["3:high", "5:high", "7:high"],
	],
	[
		"a comparison that is only logged",
		"contract T { event E(bool b); address relayer;\nfunction f() external { bool viaRelayer = tx.origin == relayer; emit E(viaRelayer); emit E(tx.origin == relayer); }\nfunction g() external { bool ok =\ntx.origin == relayer; emit E(ok); require(ok); } }",
		["4:high"],
	],
])

test("a signature check inside a loop that may not run leaves a low-confidence finding", async () => {
	const { findings } = await analyzeSource(
		"contract T { uint256 fee; mapping(address => bool) isSigner; function _check(bytes32 h, bytes[] calldata s) internal view { for (uint256 i; i < s.length; i++) { require(isSigner[ECDSA.recover(h, s[i])]); } } function f(uint256 x, bytes32 h, bytes[] calldata s) external { _check(h, s); fee = x; } }",
	)

	expect(findings).toMatchObject([{ ruleId: "missing-access-control", confidence: "low" }])
})

test("a signature check inside a loop that may run zero times is no check", async () => {
	const { findings } = await analyzeSource(
		"contract T { uint256 fee; mapping(address => bool) isSigner; function f(uint256 x, bytes32 h, bytes[] calldata s) external { for (uint256 i; i < s.length; i++) { require(isSigner[ECDSA.recover(h, s[i])]); } fee = x; } }",
	)

	expect(findings).toMatchObject([{ ruleId: "missing-access-control", confidence: "medium" }])
})

table("external-call-before-state-update", [
	[
		"other names for a guard",
		`contract T { ${LEDGER} bool busy; modifier noReentrancy() { busy = true; _; } modifier single() { require(!busy); busy = true; _; busy = false; }\nfunction f() external noReentrancy { (bool ok, ) = msg.sender.call(""); require(ok); balances[msg.sender] = 0; }\nfunction g() external single { (bool ok, ) = msg.sender.call(""); require(ok); balances[msg.sender] = 0; } }`,
		[],
	],
	[
		"a lock inside the function",
		`contract T { ${LEDGER} bool busy; function f() external { require(!busy); busy = true; (bool ok, ) = msg.sender.call(""); require(ok); busy = false; } }`,
		[],
	],
	[
		"constructors and branches that never meet",
		`contract T { ${LEDGER} uint256 n; constructor(address a) { (bool ok, ) = a.call(""); require(ok); n = 1; }\nfunction f(bool b) external { if (b) { (bool ok, ) = msg.sender.call(""); require(ok); } else { n = 1; } }\nfunction g(bool b) external { if (b) { (bool ok, ) = msg.sender.call(""); require(ok); return; } n = 1; } }`,
		[],
	],
	[
		"a branch that continues",
		`contract T { uint256 n; function f(bool b) external { if (b) {\n(bool ok, ) = msg.sender.call(""); require(ok); }\nn = 1; } }`,
		["2"],
	],
	[
		"a lock by name that only counts, and one that counts and checks",
		`contract T { ${LEDGER} uint256 n; modifier nonReentrant() { n++; _; } modifier noReentrancy() { n += 1; uint256 local = n; _; require(local == n); }\nfunction f() external nonReentrant {\n(bool ok, ) = msg.sender.call(""); require(ok); balances[msg.sender] = 0; }\nfunction g() external noReentrancy { (bool ok, ) = msg.sender.call(""); require(ok); balances[msg.sender] = 0; } }`,
		["3"],
	],
	[
		"a helper that calls, and a helper that writes",
		`contract T { ${LEDGER} function pay() internal { (bool ok, ) = msg.sender.call(""); require(ok); } function clear() internal { balances[msg.sender] = 0; }\nfunction f() external {\npay(); balances[msg.sender] = 0; }\nfunction g() external {\n(bool ok, ) = msg.sender.call(""); require(ok); clear(); } }`,
		["3", "5"],
	],
])

table("unchecked-low-level-call", [
	[
		"a send function of another contract",
		"interface IMail { function send(address a) external; } contract T { IMail mail; function f(address a, IMail m) external { mail.send(a); m.send(a); IMail(a).send(a); } }",
		[],
	],
	[
		"a result that the next call replaces",
		`contract T { function f(address a) external {\n(bool ok, ) = a.call("");\n(ok, ) = a.call(""); require(ok); } }`,
		["2"],
	],
	[
		"results thrown away or never read in assembly",
		"contract T { function f(address a) external { bool s; assembly {\npop(call(gas(), a, 0, 0, 0, 0, 0))\nlet ok := delegatecall(gas(), a, 0, 0, 0, 0)\ns := call(gas(), a, 0, 0, 0, 0, 0) } } }",
		["2", "3", "4"],
	],
	[
		"results read in assembly or later, a precompile, and a named return",
		"contract T { function f(address a) external returns (bool r) { bool s; assembly { let ok := call(gas(), a, 0, 0, 0, 0, 0) if iszero(ok) { revert(0, 0) } pop(staticcall(gas(), 4, 0, 32, 0, 32)) s := call(gas(), a, 0, 0, 0, 0, 0) r := call(gas(), a, 0, 0, 0, 0, 0) } require(s); } }",
		[],
	],
])

table("unbounded-storage-loop", [
	[
		"indirect stored limits",
		"contract T { struct Q { uint256 cnt; } Q q; address[] list;\nfunction f() external {\nfor (uint256 i; i < q.cnt; i++) {}\nuint256 n = list.length; uint256 k = n;\nfor (uint256 i; i < k; i++) {}\naddress[] memory copy = list;\nfor (uint256 i; i < copy.length; i++) {} } }",
		["3", "5", "7"],
	],
	[
		"a stored set and a linked list",
		"contract T { EnumerableSet.AddressSet members; address head; mapping(address => address) next;\nfunction f() external {\nfor (uint256 i; i < members.length(); i++) {}\naddress a = head;\nwhile (a != address(0)) { a = next[a]; } } }",
		["3", "5"],
	],
	[
		"fixed limits",
		"contract T { bool paused; uint256 cursor; uint256 first; address[] list; function f(uint256[] calldata x) external { for (uint256 i; i < 10 && !paused; i++) {} for (uint256 i = cursor; i < cursor + 50; i++) {} for (uint256 i = first; i < 10; i++) {} for (uint256 i; i < x.length; i++) { x[i]; } } }",
		[],
	],
	[
		"lists whose every push checks a fixed cap",
		"contract T { uint256 constant MAX = 8; address[] a; address[] b; address[] c; mapping(address => uint256) acc;\nfunction addA(address t) external { require(a.length < MAX); a.push(t); }\nfunction addB(address t) external { if (b.length >= MAX) revert(); b.push(t); }\nfunction addC(address t) external { require(c.length < MAX); c.push(t); } function addMore(address t) external { c.push(t); }\nfunction f() external { for (uint256 i; i < a.length; i++) acc[a[i]] = 1; for (uint256 i; i < b.length; i++) acc[b[i]] = 1; }\nfunction g() external {\nfor (uint256 i; i < c.length; i++) acc[c[i]] = 1; } }",
		["7"],
	],
])

table("weak-randomness", [
	[
		"times and rounds",
		"contract T { uint256 lastWinnerTime; uint256 raffleStart; uint256 start; uint256 constant EPOCH = 7; function f() external { lastWinnerTime = block.timestamp; raffleStart = block.number; uint32 t = uint32(block.timestamp % 2**32); uint256 e = (block.timestamp - start) % EPOCH; if (block.number % 100 == 0) { start = t + e; } uint256 d = block.timestamp % 86400; } }",
		[],
	],
	[
		"values kept in local variables",
		"contract T { function f(uint256 n) external view returns (uint256) {\nbytes32 h = keccak256(abi.encode(block.timestamp));\nuint256 x = uint256(h);\nuint256 p = block.prevrandao;\nreturn x % n\n+ p % n; } }",
		["5", "6"],
	],
	[
		"a block hash counts once",
		"contract T { function f(uint256 n) external view returns (uint256) {\nreturn uint256(blockhash(block.number - 1)) % n; } }",
		["2"],
	],
	[
		"a game on the time",
		"contract T { function f() external {\nif (block.timestamp % 15 == 0) { payable(msg.sender).transfer(1); } } }",
		["2"],
	],
])

table("tx-origin-auth", [
	[
		"a lookup, a copy and a conversion",
		`contract T { ${OWNER} mapping(address => bool) isOwner; function f() external view {\nrequire(isOwner[tx.origin]);\naddress o = tx.origin;\nrequire(o == owner);\nrequire(payable(tx.origin) == owner); } }`,
		["2:high", "4:high", "5:high"],
	],
	[
		"a counter per origin",
		"contract T { mapping(address => uint256) uses; function f() external { uses[tx.origin] += 1; } }",
		[],
	],
])

table("delegatecall-usage", [
	[
		"a helper that anyone can reach",
		"contract T { function f(address t, bytes calldata d) external { _run(t, d); } function _run(address t, bytes memory d) internal {\n(bool ok, ) = t.delegatecall(d); require(ok); } }",
		["2:critical"],
	],
])

table("selfdestruct-usage", [
	[
		"a helper that anyone can reach",
		`contract A { function f() external { _end(); } function _end() internal {\nselfdestruct(payable(msg.sender)); } }\ncontract B { ${OWNER} function f() external { require(msg.sender == owner); _end(); } function _end() internal {\nselfdestruct(payable(msg.sender)); } }`,
		["2:critical", "4:medium"],
	],
])

table("external-call-before-state-update", [
	[
		"a variable that is not put back is no lock",
		`contract T { uint256 status; bool done; ${LEDGER}\nfunction f() external { require(status == 0); status = 1;\n(bool ok, ) = msg.sender.call(""); require(ok); status = 2; balances[msg.sender] = 0; }\nfunction g() external { require(!done); done = true;\n(bool ok, ) = msg.sender.call(""); require(ok); done = true; balances[msg.sender] = 0; } }`,
		["3", "5"],
	],
	[
		"a numbered lock",
		`contract T { uint256 unlocked = 1; uint256 constant IN = 2; uint256 constant OUT = 1; uint256 s; ${LEDGER} modifier a() { require(unlocked == 1); unlocked = 0; _; unlocked = 1; } modifier b() { if (s == IN) revert(); s = IN; _; s = OUT; }\nfunction f() external a { (bool ok, ) = msg.sender.call(""); require(ok); balances[msg.sender] = 0; }\nfunction g() external b { (bool ok, ) = msg.sender.call(""); require(ok); balances[msg.sender] = 0; } }`,
		[],
	],
])

table("external-call-before-state-update", [
	[
		"a check that lets a second entry through",
		`contract T { bool busy; uint256 n; ${LEDGER}\nfunction f() external { require(busy); busy = true;\n(bool ok, ) = msg.sender.call(""); require(ok); busy = false; balances[msg.sender] = 0; }\nfunction g() external { if (busy) { n = 1; } busy = true;\n(bool ok, ) = msg.sender.call(""); require(ok); busy = false; balances[msg.sender] = 0; }\nfunction h() external { require(!busy || n == 0); busy = true;\n(bool ok, ) = msg.sender.call(""); require(ok); busy = false; balances[msg.sender] = 0; } }`,
		["3", "5", "7"],
	],
	[
		"a lock with other conditions",
		`contract T { bool busy; uint256 n; ${LEDGER}\nfunction f() external { require(!busy && n > 0); busy = true; (bool ok, ) = msg.sender.call(""); require(ok); balances[msg.sender] = 0; busy = false; } }`,
		[],
	],
])
