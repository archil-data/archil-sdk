#!/usr/bin/env sh
# Releases the Python project in the current directory: see publish.mjs.
#
#   pypi.sh sync      write package.json's version into pyproject.toml
#   pypi.sh release   sync, then build and publish it to PyPI if it isn't there
#
# A changesets snapshot version, 0.24.0-next.20261201194134, becomes the PEP 440
# dev release 0.24.0.dev20261201194134, which pip and uv skip unless asked.
set -eu

version="$(node -p 'require("./package.json").version')"
case "$version" in
  *-*) version="${version%%-*}.dev${version##*.}" ;;
esac
uv version --frozen "$version" >/dev/null

if [ "${1:-}" = "sync" ]; then
  exit 0
fi

name="$(uv run --no-project python -c 'import tomllib; print(tomllib.load(open("pyproject.toml", "rb"))["project"]["name"])')"
if curl -fsS -o /dev/null "https://pypi.org/pypi/$name/$version/json" 2>/dev/null; then
  echo "$name $version is already on PyPI."
  exit 0
fi

rm -rf dist
uv build
if [ -n "${RELEASE_DRY_RUN:-}" ]; then
  echo "Would publish $name $version to PyPI."
else
  uv publish --trusted-publishing always
fi
printf 'python/v%s\n' "$version" > "$RELEASE_TAG_FILE"
