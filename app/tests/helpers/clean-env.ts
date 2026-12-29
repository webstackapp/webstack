// Imported by the config of Vitest and of Playwright. A computer with a database
// can have variables such as PGPASSWORD. A project keeps the variables that are
// set, so they would change the results of the tests.
for (const name of Object.keys(process.env)) if (/^(PG[A-Z]+|MYSQL_\w+)$/i.test(name)) delete process.env[name]
