-- Apply once to the CSE database before deploying the new application.
-- Existing accounts must change their password.
ALTER TABLE cssys_user
    ADD COLUMN password_valid TINYINT(1) NOT NULL DEFAULT 0;
