# The conductor: Python's standard library, plus Docker's own command-line tools
# copied from Docker's official image. Nothing is installed from the internet.
FROM docker:29-cli AS docker

FROM python:3.14-slim
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY conductor.py /conductor/conductor.py
EXPOSE 4400
ENTRYPOINT ["python3", "-u", "/conductor/conductor.py"]
