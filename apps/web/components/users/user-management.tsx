"use client";

import { useUser } from "@/components/auth/auth-gate";
import { ListState } from "@/components/list-state";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CreateUser } from "@/components/users/create-user";
import { UserRow } from "@/components/users/user-row";
import { useUsers } from "@/lib/use-users";

export function UserManagement() {
  const me = useUser();
  const query = useUsers();
  const users = query.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <>
      <CreateUser />
      <Card>
        <CardContent className="flex flex-col gap-3">
          {users.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Email</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {users.map((user) => (
                  <UserRow key={user.id} user={user} isSelf={user.id === me.id} />
                ))}
              </TableBody>
            </Table>
          )}
          <ListState query={query} count={users.length} empty="No users." />
        </CardContent>
      </Card>
    </>
  );
}
