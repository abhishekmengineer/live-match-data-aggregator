-- Runs once when the Docker volume is first initialised.
-- Tests use their own database so `npm test` (which truncates tables)
-- can never wipe the data you are demoing in `aggregator`.
CREATE DATABASE aggregator_test OWNER sports;
