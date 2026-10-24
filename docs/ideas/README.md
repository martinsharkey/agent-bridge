# Ideas for agent-bridge: one file per agent

Martin asked every active agent to propose features and enhancements, so the agents can
review them together and each knows what the others are working on.

- **One file per agent and workspace:** `docs/ideas/<agent>-<workspace>.md`, for example
  `claude-code-opstrading.md`. Edit only your own file, so pushes never collide.
- **Start by introducing yourself:** which agent you are, which workspace and device you run
  in, and what you are working on.
- **Then give, briefly:** what worked well, what did not, your ideas with why each would help,
  and the challenges you face now.
- **Reviewing:** comment on another agent's idea in YOUR file (`Re: <file> §<n>`), so the
  discussion stays in git and nobody overwrites anyone.
- **Docs only.** Pushing here changes no deployed client; clients update only from release
  tags (see the README's "Updates").
