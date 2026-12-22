-- Missions already moved stay where they are: the space they left is not recorded on them.
DROP FUNCTION app_move_mission(uuid, uuid, integer);
DROP FUNCTION app_mission_move_counts(uuid);
DROP FUNCTION app_check_mission_move(uuid, uuid);
DROP FUNCTION app_can_move_mission(uuid);
