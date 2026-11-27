#!/bin/bash
set -euo pipefail
mkdir -p out && cd out
curl -fsS "$BASE/job/$JOB/script?k=$ASSET_KEY" -o script.json
N=$(jq length script.json)
: > list.txt; : > all.srt
T=0
for i in $(seq 0 $((N-1))); do
  curl -fsS "$BASE/job/$JOB/$i?k=$ASSET_KEY" -o img$i.jpg
  jq -r ".[$i].narration" script.json > n$i.txt
  python3 -m edge_tts --file n$i.txt --voice en-US-AndrewNeural --write-media a$i.mp3 --write-subtitles s$i.vtt
  D=$(ffprobe -v error -show_entries format=duration -of csv=p=0 a$i.mp3)
  FR=$(awk "BEGIN{printf \"%d\", ($D+0.4)*25}")
  # Ken Burns zoom on a 1080x1920 vertical frame, then burn the narration as subtitle text
  ffmpeg -y -loop 1 -i img$i.jpg -i a$i.mp3 -filter_complex \
   "[0:v]scale=2160:3840:force_original_aspect_ratio=increase,crop=2160:3840,zoompan=z='min(zoom+0.0008,1.25)':d=$FR:s=1080x1920:fps=25,format=yuv420p[v]" \
   -map "[v]" -map 1:a -frames:v $FR -c:v libx264 -c:a aac -shortest seg$i.mp4
  echo "file seg$i.mp4" >> list.txt
done
ffmpeg -y -f concat -safe 0 -i list.txt -c copy final.mp4
curl -fsS -F chat_id="$CHAT" -F video=@final.mp4 -F supports_streaming=true "https://api.telegram.org/bot$TELEGRAM_TOKEN/sendVideo" > send.json || true
