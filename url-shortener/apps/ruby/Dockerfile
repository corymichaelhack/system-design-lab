# Stage 1: install gems. Puma has a C extension, so this stage needs a compiler.
FROM ruby:4.0-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY Gemfile Gemfile.lock ./
RUN bundle install

# Stage 2: the image we run. It copies the built gems but not the compiler,
# which keeps the image smaller and gives an attacker fewer tools.
FROM ruby:4.0-slim
WORKDIR /app
COPY --from=build /usr/local/bundle /usr/local/bundle
COPY . .

ENV APP_ENV=production \
    PORT=8000
EXPOSE 8000

CMD ["bundle", "exec", "puma", "-C", "puma.rb"]
