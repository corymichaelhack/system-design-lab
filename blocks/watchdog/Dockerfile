# The watchdog: Postgres's own image, for psql, plus Docker's command-line tool
# copied from Docker's official image, as the conductor does. Nothing is installed
# from the internet. The script itself is not in the image: lab.compose.yaml mounts
# this folder, so the image never needs building again.
FROM docker:29-cli AS docker

FROM postgres:17
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
ENTRYPOINT ["/watchdog/watchdog.sh"]
