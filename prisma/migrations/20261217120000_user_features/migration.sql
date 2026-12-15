-- CreateTable
CREATE TABLE "user_features" (
    "user_id" TEXT NOT NULL,
    "feature" VARCHAR(50) NOT NULL,
    "granted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" VARCHAR(200),

    CONSTRAINT "user_features_pkey" PRIMARY KEY ("user_id","feature")
);

-- CreateIndex
CREATE INDEX "user_features_feature_idx" ON "user_features"("feature");

-- AddForeignKey
ALTER TABLE "user_features" ADD CONSTRAINT "user_features_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
