/** Matches project-relative paths. Supports `**`, `*` and `?`. A folder name matches its contents. */
export function matchesGlob(pattern: string, filePath: string): boolean {
	const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "")
	let source = ""

	for (let index = 0; index < normalized.length; index += 1) {
		const character = normalized[index]

		if (normalized.startsWith("**/", index)) {
			source += "(?:.*/)?"
			index += 2
		} else if (normalized.startsWith("**", index)) {
			source += ".*"
			index += 1
		} else if (character === "*") {
			source += "[^/]*"
		} else if (character === "?") {
			source += "[^/]"
		} else {
			source += character.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		}
	}

	return new RegExp(`^${source}(?:/.*)?$`, "u").test(filePath)
}
