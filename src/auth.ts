import NextAuth, { CredentialsSignin } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { z } from "zod";
import { checkPassword, isExpired, passwordStamp } from "@/lib/login-guard";
import type { Role } from "@/generated/prisma/enums";

const credentialsSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});

// Told apart from a wrong password only after the right password was typed.
export class ExpiredLogin extends CredentialsSignin {
  code = "expired";
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  session: { strategy: "jwt" },
  pages: { signIn: "/login" },
  providers: [
    Credentials({
      credentials: { username: {}, password: {} },
      authorize: async (creds) => {
        const parsed = credentialsSchema.safeParse(creds);
        if (!parsed.success) return null;

        const user = await checkPassword(parsed.data.username, parsed.data.password);
        if (!user) return null;
        if (!user.active) return null; // deactivated logins can't sign in
        if (isExpired(user)) throw new ExpiredLogin();

        return {
          id: user.id,
          name: user.name,
          username: user.username,
          role: user.role,
          passwordStamp: passwordStamp(user.passwordHash),
        };
      },
    }),
  ],
  callbacks: {
    jwt: ({ token, user }) => {
      if (user) {
        token.role = user.role;
        token.username = user.username;
        token.passwordStamp = user.passwordStamp;
      }
      return token;
    },
    session: ({ session, token }) => {
      if (session.user) {
        session.user.id = token.sub as string;
        session.user.role = token.role as Role;
        session.user.username = (token.username as string) ?? "";
        session.user.passwordStamp = (token.passwordStamp as string) ?? "";
      }
      return session;
    },
    // Called by proxy.ts on every matched request — gate the whole app behind login.
    authorized: ({ auth, request }) => {
      const { pathname } = request.nextUrl;
      if (pathname.startsWith("/login")) return true;
      return !!auth?.user;
    },
  },
});
