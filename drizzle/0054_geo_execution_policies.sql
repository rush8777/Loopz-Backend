CREATE TABLE `geo_execution_policies` (
  `org_id` text PRIMARY KEY NOT NULL REFERENCES `organizations`(`id`) ON DELETE CASCADE,
  `revision` text NOT NULL,
  `policy` text NOT NULL
);
