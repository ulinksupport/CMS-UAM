-- The change log accepts the new "update" action. Without this, ticket updates were saved in Freshdesk but missing from "Changes from the CMS".
alter table public.cms_fd_writes drop constraint if exists cms_fd_writes_action_check;
alter table public.cms_fd_writes add constraint cms_fd_writes_action_check check (action = any (array['reply', 'status', 'note', 'fields', 'create', 'type', 'update', 'delete_test', 'create_test']));
