# One Puma process with a fixed set of threads. To scale out in Weekend 2,
# we run more containers behind nginx instead of more processes in one.
threads_count = Integer(ENV.fetch("PUMA_THREADS", "5"))
threads threads_count, threads_count

port Integer(ENV.fetch("PORT", "8000"))
environment ENV.fetch("APP_ENV", "production")
