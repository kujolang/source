#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
cp ../proof.json ../transcript.txt public/
cp ../K.svg ../DepartureMono-Regular.woff2 ../DepartureMono-LICENSE.txt public/
cp ../SourceFleet.mp4 public/SourceFleet.mp4
ffmpeg -v error -y -ss 3.1 -i ../SourceFleet.mp4 -frames:v 1 -q:v 2 public/poster-mono.jpg
cp public/poster-mono.jpg public/poster.jpg
ffmpeg -v error -y -i ../captions.srt public/captions.vtt
npx --yes wrangler@4.177.0 deploy
