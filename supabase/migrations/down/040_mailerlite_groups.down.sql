-- Reverses 040_mailerlite_groups.sql. The add history is lost.
SET lock_timeout = '5s';
DROP TABLE IF EXISTS public.mailerlite_adds;
DELETE FROM settings WHERE key = 'mailerlite_groups';
