---
name: valryn-film
description: Direct a film in this Valryn Studio project folder - write cast, scenes, and shots as JSON files, then render stills, storyboards, speech, and takes with the valryn MCP tools. Use for any work on this film.
---

# Directing a Valryn film

Valryn serves the film guide itself, so it always matches its tools. Before planning or changing this project, call the `valryn` MCP tool `get_film_guide` with `topic: "workflow"` and follow it. It names the other topics to read at each step (`format`, `shot-design`, `prompting`, `tools`).

If the `valryn` MCP server is not connected, tell the user. Do not work from memory or from an older copy of the guide.

This film's own look and preferences belong in `look.md`.
