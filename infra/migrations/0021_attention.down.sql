DROP FUNCTION IF EXISTS attention_state(uuid);
DROP FUNCTION IF EXISTS notify_user(uuid, uuid, uuid, text, text, text, text, text, uuid,
                                    text, boolean, text);
DROP TABLE IF EXISTS attention_preferences;
DROP TABLE IF EXISTS notifications;
