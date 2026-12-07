# Promote the engine pin from devDependency to dependency at payload build time

The pinned engine is a devDependency in the repository manifest. The payload manifest promotes it into `dependencies` when the payload is built, so an install inside the payload root includes it. A production dependency in the repository manifest would nest duplicate engine copies downstream of the packages that already depend on it.

## Considered Options

- **A devDependency in the repository, promoted for the payload** (chosen): one engine copy per install, and the repository's production graph stays free of the engine.
- **A production dependency in the repository manifest**: rejected for the nested duplicate copies.
