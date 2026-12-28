# Source · Keep both edits

[Watch the film](https://kujo-source-b9f6d03.devio-digital.workers.dev/) · [Transcript](transcript.txt) · [Selected run data](proof.json)

Three scripted clients make real Git commits in separate checkouts. The theme and page size changes touch the same line. A scripted maintainer accepts the theme proposal after verification. Source blocks two stale attempts to advance main. The documentation rebases cleanly. The [demo script](../../scripts/contest/demo.js) resolves the settings conflict, creates revisions and reruns checks. The final commit retains both settings and the review instructions.

The film animates a local run of experimental Source at b9f6d03. It uses the Node.js implementation and its built-in scripted clients. The recorded change IDs, sessions and short hashes belong to this run. Cloudflare hosts the film only.

## Verify

From the repository root, follow the [local demo prerequisites](../../README.md), run `npm ci` and `npm run demo:contest -- --trace`. Keep the generated run directory private. From media/source run `node check.mjs ../../.contest-demo/run-XXXXXX/report.json` with the actual run path. Git, FFmpeg and ffprobe must be on PATH.

The check reads the fresh run, verifies overlapping clients and the two recovery paths, and reads the final Git files from the page-size checkout. New runs can assign different IDs and hashes. Without a report path the check covers the committed results, video streams, captions and transcript. To refresh the animation data intentionally, supply the report path to `node replay.mjs --record` and review the selected fields before rendering.

## Production

The animated branch paths and side-by-side settings use the [Source site artwork](https://kujolang.ai/images/source-review-evidence-vault-911fc6626bb9.webp), Kujo mark and Departure Mono. The [Scent Bloodshot trace](https://github.com/kujolang/scent/tree/main/docs/media/scent) separates the two stale proposals. The original Sound score ducks under ten ElevenLabs Siren v4 cues.

Run `npm ci` in this directory and `bash render.sh preview` for stills. Restore the private takes folder for a full render. For paid speech regeneration copy script.json to voice.json and run `node narrate.mjs --allow-tts`. Finish with `bash render.sh` and `node check.mjs`. The authenticated `bash share/deploy.sh` publishes the player.
