#!/bin/sh
# Serve the already built production output when `dist` exists, otherwise run
# the dev server against the current workspace. This script never builds:
# previewing must neither rebuild nor create `dist`.
if [ -d "dist" ]; then
  exec vite preview "$@"
else
  exec vite "$@"
fi
