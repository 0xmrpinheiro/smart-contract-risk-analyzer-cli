import { foldCase } from "./utils"

/** Matches project-relative paths. Supports `**`, `*` and `?`. A folder name matches its contents. */
export function matchesGlob(pattern: string, filePath: string, ignoreCase?: boolean): boolean {
	const normalized = normalize(foldCase(pattern, ignoreCase))
	const tokens = normalized.match(/\*\*\/|\*\*|./gsu) ?? []
	const characters = [...foldCase(filePath, ignoreCase)]
	/** Entry N is true when the tokens so far can match the first N characters. */
	let reached = [true, ...characters.map(() => false)]

	for (const token of tokens) {
		let seen = false
		const next: boolean[] = []

		for (const [index, before] of reached.entries()) {
			const character = characters[index - 1]
			const isSlash = character === "/"

			if (token === "**/") {
				// Nothing, or any folders.
				next.push(before || (isSlash && seen))
			} else if (token === "**") {
				next.push(before || seen)
			} else if (token === "*") {
				next.push(before || (index > 0 && next[index - 1] && !isSlash))
			} else if (token === "?") {
				next.push(index > 0 && reached[index - 1] && !isSlash)
			} else {
				next.push(index > 0 && reached[index - 1] && character === token)
			}
			seen ||= before
		}
		reached = next
	}

	return reached.some(
		(isReached, index) => isReached && (index === characters.length || characters[index] === "/"),
	)
}

function normalize(pattern: string): string {
	return pattern.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "")
}

/** Why a pattern cannot match anything, or undefined when it can. */
export function findGlobProblem(pattern: string): string | undefined {
	const parts = normalize(pattern).split("/")

	if (/^([/\\]|[a-z]:)/iu.test(pattern)) {
		return "must be a relative path"
	}
	if (pattern.startsWith("!")) {
		return 'cannot start with "!", because patterns only exclude'
	}
	if (parts.includes("..")) {
		return 'cannot contain ".."'
	}
	if (parts.some((part) => part === "" || part === ".")) {
		return "has an empty part"
	}
	if (/\{[^/]*,[^/]*\}/u.test(pattern)) {
		return "cannot list names in braces. Use one pattern for each name"
	}

	return undefined
}
