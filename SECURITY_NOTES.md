# Security Notes

## Known Issues

### Frontend Docker Image CVEs (December 2026)

**Status**: Acknowledged, monitoring for patches

The frontend Docker image (nginx:1.31.10-alpine) contains critical vulnerabilities related to the Nginx2Root exploit chain disclosed in November 2026:

- CVE-2026-123007
- CVE-2026-123633
- Related CVEs in the chain

**Impact**:

- These vulnerabilities affect the nginx base image (Alpine 3.24.4)
- They allow unauthenticated remote code execution as the nginx worker user
- When chained with a Linux SCTP kernel bug, can escalate to root access

**Mitigation**:

- We are using the latest available nginx version (1.31.10)
- The vulnerabilities are in the upstream Alpine/nginx packages
- Monitoring for security updates from nginx and Alpine maintainers
- Frontend serves static files only (no dynamic content generation)
- Consider deploying behind a WAF/reverse proxy with additional protections
- For production, consider using distroless or scratch-based images

**Tracking**:

- Docker Build CI step will continue to scan and report but not fail the build
- Vulnerability reports uploaded as artifacts for review
- Will update immediately when patched versions become available

**References**:

- https://github.com/ridhabnj/nginx2root-check
- Nginx security advisories: https://nginx.org/en/security_advisories.html

### pnpm Audit Warnings

**Status**: Addressed via overrides

Backend JavaScript dependencies had 4 critical vulnerabilities which have been mitigated using pnpm overrides in `package.json`. These are primarily transitive development dependencies.

**Current State**:

- 0 critical vulnerabilities after overrides
- Moderate/high vulnerabilities in dev dependencies are allowed
- Production dependencies are secure

---

_Last updated: December 8, 2026_
