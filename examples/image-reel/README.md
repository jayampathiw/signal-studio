# `examples/image-reel`

Two synthetic stills and a 3-second tone (`ffmpeg -f lavfi`) for the
`image-reel` template: one image and one or two lines of text per shot over a
music track, no narration. Real jobs take the images from `source.url` and the
track from the music library; `ss run-local` reads `stills/` and `music/`.

```
node --experimental-strip-types apps/worker/src/cli.ts run-local \
  --manifest examples/image-reel/manifest.json \
  --project examples/image-reel/project.json \
  --out /tmp/example-out
```
