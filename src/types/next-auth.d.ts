import type { Role } from "@/generated/prisma/enums";
import type { DefaultSession } from "next-auth";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: Role;
      username: string;
      passwordStamp: string; // see src/lib/login-guard.ts
    } & DefaultSession["user"];
  }

  interface User {
    role: Role;
    username: string;
    passwordStamp: string; // see src/lib/login-guard.ts
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    role: Role;
    username: string;
    passwordStamp: string; // see src/lib/login-guard.ts
  }
}
