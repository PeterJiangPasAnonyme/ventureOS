ALTER TABLE "agent_runs" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "access" text[];--> statement-breakpoint
ALTER TABLE "memberships" ADD COLUMN "teams" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "private_to" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "private_to" uuid;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_private_to_users_id_fk" FOREIGN KEY ("private_to") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_private_to_users_id_fk" FOREIGN KEY ("private_to") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
