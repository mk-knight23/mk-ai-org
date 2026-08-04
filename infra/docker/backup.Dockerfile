# syntax=docker/dockerfile:1
# =============================================================================
# backup — first-party image. Owner: Team B (B6).
# NEVER BUILT: Docker is not installed on the authoring machine.
# =============================================================================
# WHY THIS BASE: identical digest to the `postgres` service in
# infra/docker-compose.yml. pg_dump refuses to dump a server whose major version
# is newer than itself, and a pg_restore major mismatch is a silent-corruption
# class of bug. Building the backup tool FROM the database image makes version
# skew impossible by construction rather than by discipline.
#   pgvector/pgvector:0.8.6-pg17 resolved 2026-08-04 -> HTTP 200, digest
#   sha256:7ae6051efd0e60444282c27c7e141af07f322ce033300e727a49c3dd11075e38
#   (Debian bookworm based).
# =============================================================================

FROM pgvector/pgvector:0.8.6-pg17@sha256:7ae6051efd0e60444282c27c7e141af07f322ce033300e727a49c3dd11075e38

ENV DEBIAN_FRONTEND=noninteractive

# Package availability VERIFIED against sources.debian.org on 2026-08-04:
#   age     -> 1.1.1-1     (bookworm)
#   awscli  -> 2.9.19-1    (bookworm)
# Versions are NOT pinned here because Debian point releases move and a hard pin
# would break `docker build` on a security update. The post-install assertion
# below is what actually protects us: it fails the BUILD, loudly, if any required
# binary is absent, instead of shipping an image that silently skips encryption.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      age \
      awscli \
      ca-certificates \
      coreutils \
      cron \
      jq \
      tar \
      gzip \
      tzdata \
 && rm -rf /var/lib/apt/lists/* \
 && for bin in pg_dump pg_restore psql age aws sha256sum tar gzip jq crontab; do \
      command -v "$bin" >/dev/null 2>&1 || { echo "FATAL: required binary '$bin' missing from backup image"; exit 1; }; \
    done \
 && echo "backup image binary assertion passed"

# Scripts are copied, not bind-mounted, so the image is self-contained and a
# host-side edit cannot silently change what the scheduled job runs.
COPY infra/backup.sh        /usr/local/bin/backup.sh
COPY infra/restore.sh       /usr/local/bin/restore.sh
COPY infra/verify-backup.sh /usr/local/bin/verify-backup.sh
RUN chmod 0755 /usr/local/bin/backup.sh /usr/local/bin/restore.sh /usr/local/bin/verify-backup.sh

# Nightly backup 02:30, weekly restore-verification 03:30 Sunday. Both log to
# stdout (fd 1 of pid 1) so the json-file log driver + rotation applies and a
# failure is visible in `docker compose logs backup`.
RUN printf '%s\n' \
      'SHELL=/bin/bash' \
      'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' \
      '30 2 * * * /usr/local/bin/backup.sh >/proc/1/fd/1 2>/proc/1/fd/2' \
      '30 3 * * 0 /usr/local/bin/verify-backup.sh >/proc/1/fd/1 2>/proc/1/fd/2' \
      '' \
    > /etc/cron.d/mk-backup \
 && chmod 0644 /etc/cron.d/mk-backup \
 && crontab /etc/cron.d/mk-backup

# The staging directory is a bind-mounted volume; declare the state subdir the
# healthcheck reads so a fresh volume does not fail the check for a missing path
# rather than for a missing backup.
RUN mkdir -p /srv/backups/state /srv/backups/archive

# NOTE ON USER: this image intentionally runs cron as root. pg_dump connects over
# TCP with DATABASE_URL credentials (no local socket peer auth), so root is not
# needed for the database, but reading the :ro bind mounts of volumes owned by
# other containers' uids (node=1000, postgres=999) does require it. The container
# has cap_drop-able surface and no published ports; the trade-off is recorded in
# infra/DEPLOY.md under "Accepted risks".

CMD ["cron", "-f", "-L", "2"]
