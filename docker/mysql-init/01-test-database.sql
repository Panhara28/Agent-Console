-- Local development only (mounted by docker-compose.dev.yml). Runs once, when the MySQL
-- volume is first created. Creates the database the API e2e tests use; the e2e setup refuses
-- any database whose name doesn't end in _test.
CREATE DATABASE IF NOT EXISTS agent_console_test;
