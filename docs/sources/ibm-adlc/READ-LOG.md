# Read log: IBM, "What is the agent development lifecycle (ADLC)?"

- **Source:** https://www.ibm.com/think/topics/agent-development-lifecycle-adlc (IBM Think, by Dave
  Bergmann). Fetched 2026-10-24 by opstrading.
- **Licence:** IBM copyright. The text is **not redistributed here**. This log records the read,
  with short quotes only. Re-fetch the page to verify it.
- **Fingerprint:**
  - fetched HTML: sha256 `54974b2cbe155d56e18f36cbc9ca33cfc5446bdda196523312547fed9acf004e`
    (314,427 bytes);
  - article body as extracted text: 115 lines, sha256
    `26106f113165340fdf1e3d3003aa8dc458c17d4096432d9f2a418a408747e4aa`.
- **Read:** in full, every line of the article body, from "The agent development lifecycle
  explained" to the governance catalogue list. The last content line quoted: *"Auditability to
  expedite evidence-gathering, evaluations, approvals and red teaming"*.
- **NOT read:** the "official IBM guide to the ADLC" the article defers to for "full details,
  suggestions and specifications". It is behind a registration form at
  https://www.ibm.com/forms/mkt-whitepaper-f42e50. Retrieving it needs the owner to register. Until
  then, any mapping covers the article only.

## The six phases (IBM's names)
Plan · Code and build · Test and release · Deploy · Operate · Monitor. Code-and-build plus
test-and-release form one loop; deploy plus operate form another.

## Facts from different parts of the article (short quotes)
1. **Plan:** *"Establish and document expected agent behavior and standard operating procedures in
   natural language."* IBM also recommends *"finding the simplest solution that can address your
   specific business need."*
2. **Code and build:** *"Each AI agent should be issued a distinct identity tag to ensure that every
   action taken by an agent can be recorded, audited and properly attributed"*, and an agent's
   *"execution environment, network access and file system access should operate on the principle
   of least privilege."*
3. **Test and release:** *"Both LLM-as-a-Judge and human-in-the-loop reviews should be used"*, and
   a CI system *"helps ensure that an agent's reasoning logic doesn't break when its constituent
   models and prompts are updated."*
4. **Monitor:** keep a catalogue of agents and tools noting *"Ownership ... Versions ... Risk
   posture ... All relevant environments ... Auditability"*.

## Scope note
The ADLC is written for building and running enterprise AI agents. Our agents are the builders,
so the mapping applies the ADLC to how the agents themselves work. Each mapping in the global
rules names the phase and the quote it rests on.
