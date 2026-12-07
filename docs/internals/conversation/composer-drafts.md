# Composer draft ownership

A composer session has one owner: new, local draft, or thread. The editor is a view rather than another draft authority.

Restore failed dispatch only to the same owner key, or restore a consumed local draft into new. Deleting releases attachment ownership; consuming transfers it. Mixing those operations can delete attachments still needed by the dispatched turn.

See the [composer implementation](../../../apps/web/src/features/conversation/composer/).
