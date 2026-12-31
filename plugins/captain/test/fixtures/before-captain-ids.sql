-- The schema an empty Captain database had before Captains got ids of their own (e02244573d):
-- the numbered statements, and what that build then added on every load.
CREATE TABLE _bb_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, statement_hash TEXT);
CREATE TABLE captains (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    name TEXT NOT NULL,
    home_project_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    archived_at INTEGER,
    merge_task_key TEXT,
    dream_task_key TEXT
  , own_project INTEGER NOT NULL DEFAULT 0, hidden_at INTEGER);
CREATE TABLE crew_roles (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    captain_id TEXT NOT NULL,
    role TEXT NOT NULL,
    report_due_since INTEGER,
    contract_sent INTEGER NOT NULL DEFAULT 0 CHECK (contract_sent IN (0, 1))
  , rung INTEGER, base_branch TEXT, attached_at INTEGER, obligation_seq INTEGER NOT NULL DEFAULT 1);
CREATE TABLE notices (
    key TEXT PRIMARY KEY,
    first_seen INTEGER NOT NULL,
    sent_at INTEGER,
    snoozed_until INTEGER,
    skip_order INTEGER
  , linear_issue_id TEXT, linear_issue_key TEXT, linear_comment_id TEXT, excluded_archive_locator TEXT, dismissed_at INTEGER);
CREATE TABLE last_seen (
    captain_id TEXT NOT NULL,
    client TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (captain_id, client)
  );
CREATE TABLE crew_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    captain_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (captain_id, text)
  );
CREATE TABLE crew_rule_marks (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    rule_id INTEGER NOT NULL
  );
CREATE TABLE role_ladders (
    role TEXT PRIMARY KEY,
    rungs TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
CREATE TABLE served_instructions (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    captain_id TEXT NOT NULL,
    spec TEXT NOT NULL,
    text TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    served_at INTEGER NOT NULL
  );
CREATE TABLE captain_icons (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    kind TEXT NOT NULL CHECK (kind IN ('icon', 'image')),
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
CREATE TABLE routines (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    captain_id TEXT NOT NULL,
    name TEXT NOT NULL,
    instruction TEXT NOT NULL,
    schedule TEXT NOT NULL,
    automation_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    fired_at INTEGER,
    delivered_at INTEGER, default_key TEXT, seeded_hash TEXT, origin_default_key TEXT,
    UNIQUE (captain_id, name COLLATE NOCASE)
  );
CREATE TABLE routine_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    routine_id TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'test')),
    status TEXT NOT NULL CHECK (status IN ('sent', 'queued', 'skipped', 'failed')),
    reason TEXT,
    at INTEGER NOT NULL
  , automation_run_id TEXT, outcome_state TEXT NOT NULL DEFAULT 'pending', outcome_action TEXT, outcome_detail TEXT, outcome_at INTEGER, retried_at INTEGER, retry_confirmed_at INTEGER, wake_text TEXT, wake_id TEXT);
CREATE TABLE routine_tests (
    run_id TEXT PRIMARY KEY,
    routine_id TEXT NOT NULL,
    at INTEGER NOT NULL
  );
CREATE TABLE routine_cleanup (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('delete', 'repair')),
    project_id TEXT,
    automation_id TEXT,
    routine_id TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL
  );
CREATE TABLE issue_verdicts_carried (
    task_id TEXT PRIMARY KEY,
    task_key TEXT NOT NULL,
    carried_at INTEGER
  );
CREATE TABLE role_execution (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    settings TEXT NOT NULL,
    imported_at INTEGER,
    snapshot TEXT,
    CHECK ((imported_at IS NULL) = (snapshot IS NULL))
  );
CREATE TABLE "captain_repos" (
    captain_id TEXT NOT NULL REFERENCES captains(thread_id),
    bb_project_id TEXT NOT NULL,
    tasks_project_key TEXT,
    folder_path TEXT,
    folder_source_id TEXT,
    linear_organization_id TEXT,
    linear_team_id TEXT,
    linear_team_key TEXT,
    PRIMARY KEY (captain_id, bb_project_id),
    CHECK ((linear_organization_id IS NULL AND linear_team_id IS NULL AND linear_team_key IS NULL)
        OR (linear_organization_id IS NOT NULL AND linear_team_id IS NOT NULL AND linear_team_key IS NOT NULL))
  );
CREATE TABLE "task_owners" (
    captain_id TEXT NOT NULL,
    task_id TEXT,
    task_key TEXT,
    source TEXT NOT NULL CHECK (source IN ('created', 'dispatched', 'claimed', 'inferred')),
    recorded_at INTEGER NOT NULL,
    linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT, CHECK (task_id IS NOT NULL OR linear_issue_id IS NOT NULL)
  );
CREATE TABLE "issue_threads" (
    thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
    task_id TEXT,
    task_key TEXT,
    captain_id TEXT,
    role TEXT,
    rung INTEGER,
    preset_name TEXT,
    live_status TEXT,
    source TEXT NOT NULL,
    attached_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT, bb_project_id TEXT, CHECK (task_id IS NOT NULL OR linear_issue_id IS NOT NULL)
  );
CREATE TABLE "issue_verdicts" (
    task_id TEXT,
    task_key TEXT,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    head TEXT,
    written_at TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    mirrored_at INTEGER, mirror_abandoned_at INTEGER,
    linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT, CHECK (task_id IS NOT NULL OR linear_issue_id IS NOT NULL)
  );
CREATE TABLE "crew_reports" (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
    task_id TEXT,
    task_key TEXT,
    comment_id TEXT UNIQUE,
    first_line TEXT,
    notify INTEGER NOT NULL CHECK (notify IN (0, 1)),
    created_at INTEGER NOT NULL,
    delivery_state TEXT,
    delivery_reason TEXT,
    delivery_updated_at INTEGER
  , captain_id TEXT, wake_text TEXT, delivery_attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER,
    linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT, linear_comment_id TEXT UNIQUE, author_name TEXT, role TEXT, organization_id TEXT, team_id TEXT, lookup_token TEXT, submission TEXT, evidence_error TEXT, declared TEXT, report_hash TEXT, image_offsets TEXT, outcome_state TEXT NOT NULL DEFAULT 'pending', outcome_action TEXT, outcome_detail TEXT, outcome_at INTEGER, retried_at INTEGER, retry_confirmed_at INTEGER, CHECK (task_id IS NOT NULL OR linear_issue_id IS NOT NULL)
  );
CREATE TABLE migration_manifest(version INTEGER PRIMARY KEY CHECK(version=1), body TEXT NOT NULL);
CREATE TABLE migration_checkpoints(version INTEGER PRIMARY KEY CHECK(version=1), digest TEXT NOT NULL, audit TEXT NOT NULL);
CREATE TABLE write_intents (
 operation_id TEXT PRIMARY KEY, logical_key TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('create_task','adopt_task','comment_asked','comment_answered','comment_superseded','comment_verdict','comment_done','comment_canceled','comment_report','comment_milestone')),
 captain_id TEXT NOT NULL, organization_id TEXT NOT NULL, team_id TEXT NOT NULL, issue_id TEXT,
 sender_thread_id TEXT NOT NULL, sender_role TEXT, author_name TEXT NOT NULL,
 payload_fingerprint TEXT NOT NULL, payload_json TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','committed','quarantined','abandoned')),
 quarantine_reason TEXT, warning TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE captain_comments (
 comment_id TEXT PRIMARY KEY, captain_id TEXT NOT NULL, organization_id TEXT NOT NULL, team_id TEXT NOT NULL,
 issue_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('asked','answered','superseded','verdict','done','canceled')),
 thread_id TEXT NOT NULL, author_name TEXT NOT NULL, first_line TEXT NOT NULL,
 verdict_field TEXT, verdict_value TEXT, verdict_head TEXT, created_at INTEGER NOT NULL);
CREATE TABLE "asks" (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    task_key TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('decision', 'ship', 'access', 'improve', 'plan')),
    text TEXT NOT NULL,
    detail TEXT NOT NULL,
    options TEXT,
    asked_at INTEGER NOT NULL,
    answer TEXT,
    answered_at INTEGER,
    answer_delivered_at INTEGER,
    snoozed_until INTEGER,
    skip_order INTEGER
  , delivery_attempts INTEGER NOT NULL DEFAULT 0, next_delivery_at INTEGER, answered_by TEXT CHECK (answered_by IN ('user', 'captain')), head TEXT, verdict TEXT CHECK (verdict IN ('passed', 'skipped')), ship_data TEXT, ship_path TEXT CHECK (ship_path IN ('pr', 'direct')), message_seq INTEGER, linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT, link_url TEXT, link_label TEXT, link_bb_browser INTEGER, browser_session TEXT, option_details TEXT, feedback TEXT, steps TEXT, step_progress TEXT, dismissed_at INTEGER);
CREATE TABLE "fallbacks" (
    failed_thread_id TEXT PRIMARY KEY CHECK (failed_thread_id GLOB 'thr_*'),
    captain_id TEXT NOT NULL,
    task_id TEXT,
    task_key TEXT,
    role TEXT NOT NULL,
    from_rung INTEGER NOT NULL,
    from_label TEXT NOT NULL,
    to_rung INTEGER,
    to_label TEXT,
    base_branch TEXT,
    skipped TEXT NOT NULL,
    new_thread_id TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    woke_at INTEGER,
    created_at INTEGER NOT NULL
  , bb_project_id TEXT, held_seq INTEGER, held_checked_at INTEGER, hold_released INTEGER NOT NULL DEFAULT 0, linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT);
CREATE TABLE "pending_adoptions" (
    thread_id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    task_key TEXT,
    task_id TEXT
  , linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT);
CREATE TABLE agy_idle_judged (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    seen_updated_at INTEGER NOT NULL,
    floor_seq INTEGER
  );
CREATE TABLE cutover_state(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), tasksMode TEXT NOT NULL DEFAULT 'v1',
 freeze_at INTEGER,phase TEXT NOT NULL DEFAULT 'initial',rollback_closed_at INTEGER,warnings TEXT NOT NULL DEFAULT '[]');
CREATE TABLE cutover_recoveries(
 thread_id TEXT,kind TEXT,message TEXT,ack_at INTEGER,after_seq INTEGER NOT NULL DEFAULT -1, prior_queued TEXT NOT NULL DEFAULT '[]',PRIMARY KEY(thread_id,kind));
CREATE TABLE captain_maintenance (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL, actor TEXT, at INTEGER, reason TEXT);
CREATE TABLE maintenance_decisions(
 id TEXT PRIMARY KEY, incident TEXT NOT NULL, action TEXT NOT NULL, head TEXT NOT NULL,
 expiresAt INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open');
CREATE TABLE maintenance_decision_audit(
 id TEXT NOT NULL REFERENCES maintenance_decisions(id), event TEXT NOT NULL,
 actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(id,event));
CREATE TABLE held_routine_events (id TEXT PRIMARY KEY, action TEXT NOT NULL);
CREATE TABLE held_pauses (
 captain_id TEXT NOT NULL, routine_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 retry_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(captain_id,routine_id));
CREATE TABLE held_answer_comments (id TEXT PRIMARY KEY);
CREATE TABLE held_comment_failures (id TEXT PRIMARY KEY REFERENCES held_answer_comments(id) ON DELETE CASCADE, attempts INTEGER NOT NULL);
CREATE TABLE model_moves (
    source TEXT PRIMARY KEY, successor TEXT UNIQUE NOT NULL, settings TEXT NOT NULL, message TEXT);
CREATE TABLE model_move_steps (
    source TEXT NOT NULL REFERENCES model_moves(source) ON DELETE CASCADE,
    step TEXT NOT NULL, PRIMARY KEY(source,step));
CREATE TABLE captain_predecessors (
    captain_id TEXT NOT NULL, former_id TEXT NOT NULL, PRIMARY KEY(captain_id,former_id));
CREATE TABLE model_deliveries (
    source TEXT PRIMARY KEY, successor TEXT UNIQUE NOT NULL, settings TEXT NOT NULL, message TEXT NOT NULL);
CREATE TABLE crew_starts (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    linear_issue_id TEXT NOT NULL,
    linear_issue_key TEXT NOT NULL,
    role TEXT NOT NULL,
    rung INTEGER,
    base_branch TEXT,
    started_at INTEGER NOT NULL,
    rule_id INTEGER NOT NULL,
    round_json TEXT,
    restarts TEXT,
    failure TEXT
  );
CREATE TABLE item_images (
    captain_id TEXT NOT NULL, id TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
    stored_at INTEGER NOT NULL, error TEXT, PRIMARY KEY (captain_id, id));
CREATE TABLE review_rounds (
 captain_id TEXT NOT NULL,task_id TEXT,linear_issue_id TEXT,repo TEXT NOT NULL,
 host_id TEXT,target_repo TEXT NOT NULL,branch TEXT NOT NULL,round INTEGER NOT NULL,version INTEGER NOT NULL,
 base_ref TEXT NOT NULL,base_sha TEXT NOT NULL,prior_sha TEXT,prior_base TEXT,current_sha TEXT NOT NULL,
 reviewer_thread_id TEXT NOT NULL,source_report_comment_id TEXT,source_report_token TEXT,report_floor INTEGER NOT NULL,
 findings_json TEXT NOT NULL,dispositions_json TEXT NOT NULL,accepted_decisions_json TEXT NOT NULL,
 fixture_refs_json TEXT NOT NULL,check_evidence_json TEXT NOT NULL,final_round INTEGER NOT NULL,
 rescope_reason TEXT,standalone_baseline TEXT,updated_at INTEGER NOT NULL, bb_project_id TEXT,
 CHECK ((task_id IS NULL) != (linear_issue_id IS NULL)),
 UNIQUE(captain_id,task_id,repo,version), UNIQUE(captain_id,linear_issue_id,repo,version));
CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('answer', 'result', 'blocker')),
    task_key TEXT,
    text TEXT NOT NULL,
    detail TEXT NOT NULL,
    posted_at INTEGER NOT NULL,
    message_seq INTEGER,
    seen_at INTEGER,
    dismissed_at INTEGER,
    -- Audit only: who took the note off the banner. Nothing reads it.
    dismissed_by TEXT CHECK (dismissed_by IN ('user', 'captain'))
  , link_url TEXT, link_label TEXT, link_bb_browser INTEGER, browser_session TEXT, linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT);
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(0,0,'d2dfbd59f11284884deb8c927a1c939d87d5f46bfcd6ebed71534cebf94c0b50');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(1,0,'5be727a62d98c744e34283f91137f3ade42a80271bd9e8b41c76c42268bea9f5');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(2,0,'0ae796c686a1f509bae96acfce58c35d006fc1eb7237aaba98dd0dbf340924b2');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(3,0,'e68e7b2b9e003b6335a57955020dbd710d5b1f133bdaee80a5bf885034bc0732');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(4,0,'ce9d68165f8a8d8b32c9e528cd3e962c599ac83e56e6f296636d895ddd54813f');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(5,0,'c8d78cdd9b81d1d15b6eb5916688d178450cdda965ab3f9485451da4d1a1d181');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(6,0,'1b7ad21abce57fe7c12f9fb900dcf17f248fc7cc22e3f5f6dc8ea698e1ec67ec');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(7,0,'b87b0dc8f6c31aa2bb82e34c40e18ce2221504a4366ebcf131331c5cf34d64b7');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(8,0,'bddbbb7d950d2322ae43084e2374db9bfd0781383469bc962f6d4048bead3722');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(9,0,'e72153ea31fdbc3735891febe55285d485ecc44ea5138f12594846b966916572');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(10,0,'221ef32757ab37c3551df78e6fce4c2d238dbdd934b28bb30a41a01fca337136');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(11,0,'be5898a0bc4a38faeab203a32be3ca574f27dd2613997654bc45a78df9b196ef');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(12,0,'5709d8f86396ca254a998e5a02a2ba474f81a7bfc8445f0bbcae0ac67cc214de');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(13,0,'c1e12b0df76298f3087b9dac9f4a4890c46fb2a358041bebe081fb76b61c9c78');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(14,0,'9bed960a56186ec03cf660eb480a13602600213bc39378b5755f7ee93d8973da');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(15,0,'c3cfad274f7633cac74a35ab5eb27079319a35eab1c9452f7e6ed98b0de707dc');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(16,0,'426bdad6a2db67d95fbe5cd38beeba89d378e1f781719f50ccb6009b9994e1d9');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(17,0,'470df4b722b1962e442900e378f155102ae0905489d9afa41e961709ece4767e');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(18,0,'39cc5bbefce0a8b6fa93d67338ff084d07b5ff1197d53bad5178dcc299775df6');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(19,0,'2bc20b4935d916f80f1adab0819878ffb41fa07e50d963f7ec37bc0725394c88');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(20,0,'06408cb3cd4a72751390a5c778995479d54393565fab4f87c682325c22c06bf1');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(21,0,'8dff08ac2a8d940c9322c2a392aceadeeea996dcf85422d483ac7ea33a900578');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(22,0,'c562e52cd7e1cc898e58a1f5beeaac1937c3644a35b2f585e0c263c87bd0a363');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(23,0,'738b65ee6ae452bde3ba3290eaec175e4cad24127baf128c05196e88c5b46f87');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(24,0,'76ba68ce684e5c11b50fd454a10935b24c226650eaac974f3f9f2ed9eb8cedbe');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(25,0,'14a093ac6f693d67e93191bb1da8dbc6fc0a39c512e0ede1198720ab452f666d');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(26,0,'9cad3f8d350918faf2f13905155ff2f64fe42ef0db18ba50cfa4be127140ad41');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(27,0,'392c7c680da66e7849309ccab42b5e4f07a3f14fb30a2bc5cc5191999ba1cf0c');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(28,0,'21c94fd3206fa3f25103fcab71d26736a829f28b75201154a250d302e2cd46ef');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(29,0,'6c05b7cd2565f952c48b3cb25a28579e470b019bcf66e4783eb05af9af8f0c70');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(30,0,'7328b30462322152716b0f6ffb01c24ecc43d5143d88a0ab8c70036366c46be4');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(31,0,'9f486187cea91ccdb7f192ee8bf6c5939f3ad3af38d180a1bfc07d75fe268995');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(32,0,'c5caa20b50c201f58bc08669d3f8f1d5c0e685697ed7f4e2f501b34496f9f180');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(33,0,'c6c2b1db7e38de11b68a0565a6f490669fcf877fc711f29ae25f54d4f6f916ad');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(34,0,'705823a8f0a0855a3728624d0c040fe3c007510f156254162e411cf75d6b7f7b');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(35,0,'b1be317145fc910dc40609662347c5b2c8cb982fcdbc6740467aa12fe786418e');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(36,0,'642dd1aad6eb859566c53c0f0db0a603e6cde19a4f84def84d6ac90463211a3a');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(37,0,'3ba1a31080c8a225b7e729e286d4d0afe26dda90ee1d034d9536ece3e1978ccb');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(38,0,'a779e6ef2f8514aed56570f11c76b560f451b43a16da26f46660753136df9c3c');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(39,0,'c626c039fd347b5f57d4f43733fbd71578199b5131b0544eed73139f8c0fb6d2');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(40,0,'ee4faa494c76e14efd61c6e1bc1ff9b8991bb1a5b914914e827f17aeb4130efe');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(41,0,'a7bb5b1cc35d02efeb08dcb4dea03a21e8e2e912c0867cbd516add0280b34802');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(42,0,'e70a569db33a046144e502c81525a3304ce4f9448d8e9c2afa6b9ffe0f93ff82');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(43,0,'a4b299c5d1e78bf9e2281224275170ec2e5d9b41b5d3a444a736f2b25e5856d8');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(44,0,'57aa097eb974eebbc3dc891de5335066adb60f457cf7526fa6d4794f38ee4784');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(45,0,'c5b23bd4f006e6f89eccdf8bb14d5c79d72717212fe3a4c034eba5b8e8064ce4');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(46,0,'540c7a16d3db9fb3b4330da63473d7cc379b7c1bbceb0216dcc6ab1ce1fa96c2');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(47,0,'6a4d5467b073d74df042d5caa28dcfb1dd991bfc8943522e748e633caf1b112d');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(48,0,'4539dd793b18b1c57b5babb7b654b5486dae9a78d91a712bf12ce3f622db34a5');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(49,0,'7a86cc091e7bbc8657abeb14c6c92d2d6765b9cac125530c26a2b35af1cf983f');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(50,0,'112f98af1e70fd5213a5a2ddbed36776d46e2fbbab3e39d9dd0412c9ec7a7a7f');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(51,0,'57985b6066c3db745c861189eab3d29390d2619a581a71594e82ed809cd72c4e');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(52,0,'83ffec692e31d61103539a95aa745ee724011f3c3628784c31ab7fc6cad1c8b5');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(53,0,'e2415f7f5c594d7053888e63c4784a84d4e2e5ba884e5c8557747df3b0442d58');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(54,0,'7643f7cc805a263f20d6cf9bc850eefa36f47723bdde01ce3452247f73196ca0');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(55,0,'0475ebceec60b55016daed6c534b0db98370f14b54398bfa51f85458547711f5');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(56,0,'f213b034d10e6103358c06e69bd313a04f33db474d7832c741ef491bb98795fc');
INSERT INTO "_bb_migrations"(id,applied_at,statement_hash) VALUES(57,0,'c27efed6218058a2a40963b5668c353d9415d7aea1beb4c2960e94e26a9b63bf');
INSERT INTO "cutover_state"(singleton,tasksMode,freeze_at,phase,rollback_closed_at,warnings) VALUES(1,'v2',NULL,'applied',NULL,'[]');
INSERT INTO "captain_maintenance"(singleton,enabled,actor,at,reason) VALUES(1,0,NULL,NULL,NULL);
CREATE INDEX routine_runs_by_routine ON routine_runs (routine_id, at DESC, id DESC);
CREATE INDEX issue_verdicts_uncarried ON issue_verdicts_carried (task_id)
   WHERE carried_at IS NULL;
CREATE UNIQUE INDEX captain_bound_team ON captain_repos(captain_id,linear_organization_id,linear_team_id)
    WHERE linear_team_id IS NOT NULL;
CREATE UNIQUE INDEX task_owners_task_id ON task_owners (captain_id, task_id) WHERE task_id IS NOT NULL;
CREATE UNIQUE INDEX task_owners_linear_issue_id ON task_owners (captain_id, linear_issue_id) WHERE linear_issue_id IS NOT NULL;
CREATE UNIQUE INDEX issue_threads_task_id ON issue_threads (thread_id, task_id) WHERE task_id IS NOT NULL;
CREATE UNIQUE INDEX issue_threads_linear_issue_id ON issue_threads (thread_id, linear_issue_id) WHERE linear_issue_id IS NOT NULL;
CREATE INDEX issue_threads_by_task ON issue_threads (task_id);
CREATE INDEX issue_threads_by_task_native ON issue_threads (linear_issue_id);
CREATE INDEX issue_threads_by_thread ON issue_threads (thread_id, attached_at);
CREATE UNIQUE INDEX issue_verdicts_task_id ON issue_verdicts (task_id, field) WHERE task_id IS NOT NULL;
CREATE UNIQUE INDEX issue_verdicts_linear_issue_id ON issue_verdicts (linear_issue_id, field) WHERE linear_issue_id IS NOT NULL;
CREATE INDEX issue_verdicts_unmirrored ON issue_verdicts (recorded_at)
   WHERE mirrored_at IS NULL AND mirror_abandoned_at IS NULL;
CREATE INDEX crew_reports_by_thread ON crew_reports (thread_id, notify, task_id, created_at);
CREATE INDEX crew_reports_by_thread_native ON crew_reports (thread_id, notify, linear_issue_id, created_at);
CREATE INDEX crew_reports_unread ON crew_reports (first_line, id)
   WHERE first_line IS NULL AND comment_id IS NOT NULL;
CREATE INDEX crew_reports_due ON crew_reports (next_attempt_at, id);
CREATE INDEX crew_reports_by_task ON crew_reports (task_id, created_at, id);
CREATE INDEX crew_reports_by_task_native ON crew_reports (linear_issue_id, created_at, id);
CREATE INDEX native_notice ON notices(linear_comment_id);
CREATE UNIQUE INDEX write_intents_active_logical ON write_intents(logical_key) WHERE status IN ('pending','quarantined');
CREATE INDEX write_intents_committed ON write_intents(logical_key) WHERE status='committed';
CREATE INDEX write_intents_captain ON write_intents(captain_id,status,created_at);
CREATE INDEX captain_comments_issue ON captain_comments(organization_id,team_id,issue_id,created_at);
CREATE INDEX issue_threads_active ON issue_threads (thread_id) WHERE live_status IS NULL OR live_status IN ('starting','working','idle','errored','blocked');
CREATE INDEX asks_open_steps ON asks (captain_id, asked_at)
      WHERE answer IS NULL AND steps IS NOT NULL;
CREATE INDEX asks_dismissed
      ON asks (captain_id, kind, task_key, dismissed_at) WHERE dismissed_at IS NOT NULL;
CREATE INDEX asks_dismissed_native ON asks(captain_id,kind,linear_issue_id,dismissed_at) WHERE dismissed_at IS NOT NULL;
CREATE INDEX asks_native ON asks(linear_issue_id,answer);
CREATE INDEX maintenance_open ON maintenance_decisions(expiresAt) WHERE state='open';
CREATE UNIQUE INDEX report_token ON crew_reports(lookup_token);
CREATE INDEX report_evidence_error ON crew_reports(captain_id) WHERE evidence_error IS NOT NULL;
CREATE UNIQUE INDEX report_submission ON crew_reports(submission);
CREATE INDEX item_images_failed ON item_images (captain_id) WHERE error IS NOT NULL;
CREATE INDEX item_images_by_id ON item_images (id);
CREATE INDEX report_outcomes ON crew_reports(captain_id) WHERE outcome_state='pending' AND notify=1 AND delivery_state='delivered';
CREATE UNIQUE INDEX routine_wake ON routine_runs(wake_id) WHERE wake_id IS NOT NULL;
CREATE INDEX notes_on_banner ON notes (captain_id, posted_at)
    WHERE dismissed_at IS NULL;
CREATE INDEX notes_native ON notes(captain_id,kind,linear_issue_id);
CREATE TRIGGER retire_maintenance_decisions AFTER UPDATE ON captain_maintenance
 WHEN OLD.enabled=1 AND NEW.enabled=0
 BEGIN
 INSERT INTO maintenance_decision_audit SELECT id,'cancelled',NEW.actor,NEW.at FROM maintenance_decisions WHERE state='open';
 UPDATE maintenance_decisions SET state='cancelled' WHERE state='open';
 END;
CREATE TRIGGER queue_routine_pauses AFTER INSERT ON held_routine_events
 BEGIN
 DELETE FROM held_pauses WHERE captain_id=NEW.id;
 INSERT INTO held_pauses(captain_id,routine_id)
 SELECT captain_id,id FROM routines WHERE captain_id=NEW.id AND NEW.action='pause';
 END;
CREATE TRIGGER clear_routine_pauses AFTER DELETE ON held_routine_events
 BEGIN DELETE FROM held_pauses WHERE captain_id=OLD.id; END;
CREATE TRIGGER hold_answer_comment AFTER UPDATE OF answer ON asks
 WHEN OLD.answer IS NULL AND NEW.answer IS NOT NULL AND NEW.dismissed_at IS NULL
 AND (NEW.task_key IS NOT NULL OR NEW.linear_issue_id IS NOT NULL) AND (SELECT enabled FROM captain_maintenance)=1
 BEGIN INSERT OR IGNORE INTO held_answer_comments VALUES(NEW.id); END;
CREATE TRIGGER invalidate_manifest AFTER UPDATE ON migration_manifest BEGIN DELETE FROM migration_checkpoints; END;
CREATE TRIGGER remove_manifest AFTER DELETE ON migration_manifest BEGIN DELETE FROM migration_checkpoints; END;
CREATE TRIGGER routine_origin AFTER INSERT ON routines WHEN NEW.default_key IS NOT NULL BEGIN UPDATE routines SET origin_default_key=NEW.default_key WHERE id=NEW.id; END;
CREATE TRIGGER routine_seed AFTER UPDATE OF default_key ON routines WHEN NEW.default_key IS NOT NULL AND NEW.origin_default_key IS NULL BEGIN UPDATE routines SET origin_default_key=NEW.default_key WHERE id=NEW.id; END;
