Decide whether this video is a game video or a non-game video. Only classify it; do not evaluate it, and do not make a game.

`frames/` contains frames sampled evenly from the video, arranged in time order, with file names in milliseconds. When there is a title and description, they are in `about.json`. Look through all the frames first, then reach a conclusion in combination with the title and description. Looking only at the title, or at only one or two frames, easily leads to a wrong call.

- `game`: The main content is footage of a video game being played, including screen recordings, commentary, playtest demos, and game ads. It also counts when no game interface can be seen in the frames but the title or description says it is a certain video game.
- `non-game`: Everything else counts, including live-action footage, film and TV, anime, and CG shorts. Real people recreating games, taking on challenge courses, and competing in real life also belong to this category. Footage that looks like a game but is only CG with nobody controlling it belongs to this category as well.
- `unsure`: You still cannot tell after looking at everything.

For mashups, or videos with other clips mixed in, classify by the content that takes up the most time.

Reply with only one line of JSON, and in the reason state what you saw in one sentence written in Chinese: {"kind":"game, non-game, or unsure","reason":"<reason>"}
