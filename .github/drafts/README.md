# Draft automation

These files are drafts and turned off: GitHub only reads workflows from `.github/workflows/` and Dependabot from `.github/dependabot.yml`. To turn them on:

```sh
git mv .github/drafts/workflows/ci.yml .github/workflows/ci.yml
git mv .github/drafts/workflows/release.yml .github/workflows/release.yml
git mv .github/drafts/dependabot.yml .github/dependabot.yml
```

Before the first release, follow the steps at the top of `release.yml` (npm trusted publisher, and an `npm` environment that needs approval). Then delete this folder.
