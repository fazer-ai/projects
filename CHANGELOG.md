# Changelog

Notes an operator needs at release time. The full list of changes of a release is its notes on git.fazer.ai, generated from the merged pull requests.

## Unreleased

- The session cookie is renamed to `__Host-projects_session` in production (`projects_session` in development), fazer-ai/projects#693. In this release the old name, `projects_auth_token`, is still the session and both names are written with the same token, so a rolling update or a rollback signs nobody in or out by mistake. **The next release reads the new name and stops writing the old one** (fazer-ai/projects#721) (`docs/deploy.md`, "After the release with the session cookie rename").
