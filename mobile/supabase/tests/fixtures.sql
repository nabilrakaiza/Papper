-- Staff accounts members_test.sql needs. Superadmin PIN: 123456. Test-only values.
set session_replication_role = replica;
insert into auth.users(id,email) values
 ('00000000-0000-0000-0000-00000000000a','super@x'),('00000000-0000-0000-0000-00000000000b','owner@x'),
 ('00000000-0000-0000-0000-00000000000c','kasir@x'),('00000000-0000-0000-0000-00000000000d','admin@x');
insert into profiles(id,role,name,pin_hash) values
 ('00000000-0000-0000-0000-00000000000a','superadmin','Super', extensions.crypt('123456', extensions.gen_salt('bf'))),
 ('00000000-0000-0000-0000-00000000000b','owner','Owner',null),
 ('00000000-0000-0000-0000-00000000000c','cashier','Kasir',null),
 ('00000000-0000-0000-0000-00000000000d','admin','Admin',null)
on conflict (id) do update set role=excluded.role, name=excluded.name, pin_hash=excluded.pin_hash;
set session_replication_role = origin;
