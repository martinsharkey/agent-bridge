# Machine layout: `innovox/` and `workspaces/` (#67)

**Status:** draft for the owner's approval. **Author:** claude (lead), 2026-10-29. **Supersedes:** the parts of `docs/workspace-structure.md` (fc87184) that put tool source or config under the home directory.

## 1. The owner's decisions this design follows (verbatim, 2026-10-29)

1. "I asked Bob to look at a model whereby the develop folder structure is separate from the the project being developed. The agent-bridge is an Innovox tool so I I need two primary folders." Names chosen: `innovox/` and `workspaces/` (#67).
2. On where tools live: "It needs to be in the workspace with the ability to communicate within and then without with a later change." (#53)
3. On tool config: "If it is part of the agent bridge deployment and part of the developer tools which should be separate from the project that's built using the developer tools then it should be checked into GitHub and pulled from there on agent bridge setup". (#53)
4. Final ruling, 2026-10-30: "I keep saying that it's one copy per workspace because the Bob brief case is project specific and the roles are local to the workspace and not global." This supersedes the 2026-10-29 architecture plan wherever it installs the bridge once at `~/.agent-bridge` or commits `.mcp.json` pointing at `${HOME}`.
5. Still in force: workspace isolation (#53, 2026-10-26; spec 2026-10-25 §11), no hard-coding, and no manual steps for the owner.

## 2. The layout

```
<root>/
├── innovox/                  Innovox's own products: their source and development
│   ├── agent-bridge/         git clone of github.com/martinsharkey/agent-bridge (includes registry/)
│   ├── briefcase/            the briefcase product
│   ├── innovox/              brand and website
│   └── corpora/              vendor documentation, developed here; projects get it only inside a release
└── workspaces/               the things built WITH the tools, one isolated folder each
    └── <workspace>/
        ├── <the project's own files>      committed to the project's repo
        ├── .workspace-profile.json        committed: which registry tools this workspace needs
        └── .agent-bridge/                 git-ignored; owned by the bridge
            ├── runtime/<version>/         the bridge plus its registry servers, installed from a GitHub release tag
            ├── <server-id>/               each registry server's data (for example session-memory/)
            ├── messages/  audit/  init.json
            └── policy.json
```

Three layers, each with one owner:

| Layer | Lives in | Source of truth | Who writes it |
|---|---|---|---|
| Tool source | `innovox/<product>/` | GitHub (the product's repo) | Developers of that product, through its review gate |
| Tool runtime and config | `<workspace>/.agent-bridge/` | A GitHub **release tag**, pulled on setup and update | The bridge only (setup, updater, doctor) |
| Project | `<workspace>/` (everything else) | The project's own repo | The project's agents |

## 3. Rules

1. **Runtime comes from releases, not from `innovox/`.** Setup and the updater install `<workspace>/.agent-bridge/runtime/<version>/` from the release tag on GitHub, as the updater does today. A workspace never runs code from a development clone, so unreleased work in `innovox/agent-bridge` cannot reach a project.
2. **Registry tools travel with the bridge release.** `registry/<id>/` ships in the agent-bridge release. Setup reads `.workspace-profile.json`, installs each listed tool into the workspace runtime, and keeps its data in `<workspace>/.agent-bridge/<id>/`. Third-party tools such as backlog.md are pinned by version in the registry manifest (`backlog` → backlog.md 1.55.3).
3. **Hosts' MCP configs are generated, not owned by the project.** Setup and doctor write `.mcp.json`, `.roo/mcp.json` and `.bob/mcp.json` from the registry manifests, with paths that use the host's own variables (`${workspaceFolder}`, `${CLAUDE_PROJECT_DIR}`, and `USERPROFILE` on Windows, per #50). No absolute or home paths. The bridge adds these files to the project's `.gitignore`, so the project repo carries only `.workspace-profile.json`. (The rule: tool config is versioned with the tool on GitHub, ruling 3.)
4. **No tool reads `<root>`.** Everything is relative to the open workspace, so the root is a convention, not a setting. Nothing to configure, nothing hard-coded. The only exception is a tool developer opening `innovox/<product>/` as their own workspace.
5. **Communication stays in the workspace** (the local bus). Reach beyond it, the lead-only global bus of #47, is a later change and is out of scope here.
6. **Agents never write outside their open workspace.** `innovox/` is reached only by opening it as a workspace (tool development) or through a release.

## 4. What this changes in today's documents

- `docs/workspace-structure.md` (fc87184): replace "source in `~/.agent-bridge/registry`, configs committed with `${HOME}`" with rules 1–3 above, and the anti-pattern row "use `${HOME}/.agent-bridge/...`" with "use the workspace runtime".
- `registry/README.md`: the same correction ("Server source is in `~/.agent-bridge/registry/<id>/`" becomes the workspace runtime).
- Spec 2026-10-25 §11 stands unchanged. This design adds `innovox/` for development and the registry.

## 5. Migration (no manual steps)

| Step | What moves | How | When |
|---|---|---|---|
| M1 | `~/.agent-bridge` to each workspace's `.agent-bridge/runtime/` | The self-heal repair (v0.6.4) named in spec 2026-10-25 §11, built as v0.7.0 plan Task 12b. The home copy stays read-only until every workspace has moved, then the bridge removes it. | v0.7.0 |
| M2 | `vrag/` data to `.agent-bridge/session-memory/` | Updater migration, fixing the data-loss defect found in review of fc87184 | v0.6.6 |
| M3 | Development clones to `innovox/<product>/` (for example today's `agenticsquadtemplate/dev/agent-bridge` becomes `innovox/agent-bridge`) | The lead moves them with git's own worktree repair. No project depends on these paths (rule 1). | After approval, any time |
| M4 | Project folders to `workspaces/<name>/` | Approving D2 is the owner's approval for every move, so there is no per-move click. The bridge moves a folder when no window has it open, then reopens it at the new path with the editor's open-folder command. The old path is left as a link until no window uses it. | After approval, one workspace at a time |
| M5 | Host configs that fc87184 told projects to commit with `${HOME}` paths | `doctor --fix` regenerates them (rule 3), adds them to `.gitignore`, and removes them from the git index without deleting the files. The removal is committed by the workspace's lead, through its review gate. | v0.6.6 |

## 6. Decisions needed from the owner

- **D1, where `<root>` is.** Proposed: `~/Documents` on macOS and `%USERPROFILE%\Documents` on Windows, where the folders already are.
- **D2, which existing folders go where.** Proposed: `innovox/`: agent-bridge, Innovox (website and brand), the briefcase. `workspaces/`: agenticsquadtemplate, rfp-platform, opstrading, agenticsquad, and each client project folder. agenticsquadtemplate currently also holds Innovox product work (the skeleton and the briefcase plans). Should that work move to `innovox/briefcase/` first?
- **D3, Bob's registry commit (fc87184).** Keep it on main and correct the docs per §4, or revert it until B2 is approved?

## 7. Tests (when built)

- A fresh setup in an empty folder writes nothing outside that folder except the editor extension.
- Setup with `.workspace-profile.json` listing `backlog` installs backlog.md 1.55.3 into the runtime and generates host configs with no absolute or home path (fails on any `/Users/`, `C:\`, `~` or `${HOME}`).
- Two workspaces under `workspaces/` each install and update without touching the other's files.
- After M2, existing vrag data answers the same query from `session-memory`.
- The generated configs are git-ignored and `.workspace-profile.json` is not.
- M5: a workspace that already tracks `.mcp.json` with a `${HOME}` path fails `doctor`. After `doctor --fix`, the file is regenerated with no home path, is git-ignored, and is no longer in the index.
