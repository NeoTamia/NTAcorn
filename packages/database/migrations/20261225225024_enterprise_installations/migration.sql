-- GitHub reports installations on enterprise accounts too (contracts: GitAccountType gains Enterprise).
ALTER TABLE "git_installations" DROP CONSTRAINT "git_installations_account_type_valid", ADD CONSTRAINT "git_installations_account_type_valid" CHECK ("account_type" in ('User', 'Organization', 'Enterprise'));
