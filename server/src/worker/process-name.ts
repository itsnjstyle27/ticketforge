// Imported first by the worker entrypoint so the shared logger labels every line with this process.
process.env.TF_PROCESS ??= "ticketforge-worker";
