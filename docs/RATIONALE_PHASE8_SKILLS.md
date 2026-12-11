# Phase 8 — Skills installer: rationale and impact

Blueprint §11, README "Skills and preview", SECURITY R12. Written before the code (CLAUDE.md rule 15).

## What is built
A GitHub skill installer that only ever **reads** what it downloads. Flow: the user types a source → main resolves it to a commit SHA → downloads that commit's tarball → inspects it in memory → shows what is inside → on a native confirmation writes one Agent Skill to disk, **disabled and pending review**.

## Decisions
- **No new dependency.** The tarball is read with Node's `zlib` plus a small tar reader in `src/main/skills/archive.ts`. Owning the reader is what lets us reject links, traversal and bombs before anything touches disk. `git clone` was rejected: it brings submodules, filters, LFS and symlink checkout into play.
- **Fixed hosts only.** `api.github.com` (ref → SHA) and `codeload.github.com` (tarball by SHA), HTTPS, redirects refused. No token is sent; private repos are out of scope. Rate-limit responses are reported as such.
- **Pinning.** The install is keyed to the full commit SHA. Each file's SHA-256 and a tree checksum go into the manifest. Listing re-hashes files and flags an install whose files changed on disk; a modified skill cannot be enabled.
- **Static inspection only.** Nothing from the archive is executed, imported or installed as a package. Inspection reports: Agent Skills (`SKILL.md`), other components (MCP config, CLI package, IDE extension) which are shown but **not installable here**, script files, network hosts referenced, and any `allowed-tools` the skill asks for. That last one is displayed as a request; Orbyte grants nothing from it.
- **Archive defences.** Caps on download size, unpacked size, entry count, file size and path length; symlinks, hardlinks and device entries rejected; `..`, absolute paths, drive letters, backslashes, NUL, Windows reserved names and case-insensitive duplicates rejected; `.gitmodules` flagged.
- **Scopes.** Project: `<workspace>/.orbyte/skills/<name>/`. Machine: `<userData>/skills/<name>/`. The project base is refused if `.orbyte` or `skills` is a link or resolves outside the workspace.
- **State on disk, not in the DB.** One manifest file per skill (`.orbyte-skill.json`, Zod-validated). No migration; a project's skills travel with the folder. The manifest stores no local path.
- **Update, rollback, disable, uninstall.** Installing a different SHA over an existing skill keeps the previous version (one level) for rollback and shows added/removed/changed files first. Update and rollback always leave the skill disabled. Uninstall only removes a directory that holds an Orbyte manifest.
- **Main owns everything.** The renderer sends a source string, a preview token and names; never paths, URLs or file content. Install, enable, rollback and uninstall each need a native main-process confirmation. All channels that fetch or write are `write` (blocked in safe mode).

## Not in this phase
- The agent does not read installed skills yet (loading instructions on demand is later work). Enabling a skill is recorded but changes no agent behaviour today.
- MCP servers, CLI tools and extensions are detected and listed only.
- Private repositories and non-GitHub sources.

## Residual risks
- A skill's text is still untrusted prompt content once the agent loads it (A1). Review-before-enable is the control; it is a human check, not a guarantee.
- Network hosts and scripts are found by pattern; obfuscated references can be missed. The panel says "found", not "complete".
- Live GitHub behaviour (the `application/vnd.github.sha` response, codeload tarball layout, rate-limit headers) is exercised only through fakes unless the opt-in live test is run.
