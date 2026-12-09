# Stage 1: install gems. Puma has a C extension, so this stage needs a compiler.
FROM ruby:4.0-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY Gemfile Gemfile.lock ./
# Require a complete lockfile at build time; startup must not modify it.
RUN BUNDLE_FROZEN=true bundle install

# Stage 2: the image we run. It copies the built gems but not the compiler,
# which keeps the image smaller and gives an attacker fewer tools.
FROM ruby:4.0-slim
RUN groupadd --gid 10001 app \
    && useradd --no-log-init --uid 10001 --gid app \
       --create-home --shell /usr/sbin/nologin app
WORKDIR /app
# Keep code and gems owned by root; the runtime user only needs to read them.
COPY --from=build /usr/local/bundle /usr/local/bundle
COPY . .

ENV APP_ENV=production \
    PORT=8000 \
    BUNDLE_FROZEN=true
EXPOSE 8000

# Puma and commands such as the seed script run without root privileges.
USER 10001:10001
CMD ["bundle", "exec", "puma", "-C", "puma.rb"]
