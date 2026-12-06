import * as readline from "node:readline";
import { Readable, Writable } from "node:stream";
import { eq, or, sql, SQL } from "drizzle-orm";
import "../src/config/env";
import { db, pool } from "../src/db/client";
import { normalizeEmail, normalizePhoneNumber } from "../src/db/normalize";
import { users } from "../src/db/schema";
import { DbExecutor, recordSecurityAudit } from "../src/services/auth/audit.service";
import { AuthDomainError } from "../src/services/auth/auth.service";
import { hashPassword, validatePassword } from "../src/services/auth/password.service";
import { withSuperAdminRoleGuardLock } from "../src/services/auth/session.service";
import {
  ManagedUserDto,
  SUPER_ADMIN_MIN_PASSWORD_LENGTH,
  toManagedUserDto,
} from "../src/services/auth/user-management.service";

const FORBIDDEN_CLI_PASSWORD_FLAG_REGEX =
  /^(-p|--password|--pass|--pwd|--secret)(?:=.*)?$/i;

/**
 * Ensures no password or secret argument was passed on the command line (where it would
 * be visible in process listings and shell history).
 */
export function assertNoCliPasswordArguments(
  argv: ReadonlyArray<string>
): void {
  for (const arg of argv) {
    const trimmed = arg.trim();
    if (
      FORBIDDEN_CLI_PASSWORD_FLAG_REGEX.test(trimmed) ||
      /^password=/i.test(trimmed)
    ) {
      throw new AuthDomainError(
        400,
        "CLI_PASSWORD_ARGUMENT_FORBIDDEN",
        "Passing passwords via CLI arguments is prohibited. Use the masked interactive prompt."
      );
    }
  }
}

/**
 * Reads a line of secret input (such as a password) from `inputStream` while suppressing
 * character echo on `outputStream`. Only writes the initial prompt and a trailing newline.
 */
export async function promptHiddenInput(
  promptLabel: string,
  inputStream: Readable = process.stdin,
  outputStream: Writable = process.stdout
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let muted = false;

    const mutableOutput = new Writable({
      write(chunk, encoding, callback) {
        if (!muted) {
          outputStream.write(chunk, encoding);
        }
        callback();
      },
    });

    const rl = readline.createInterface({
      input: inputStream,
      output: mutableOutput,
      terminal: true,
    });

    rl.question(promptLabel, (answer) => {
      muted = false;
      outputStream.write("\n");
      rl.close();
      resolve(answer);
    });

    muted = true;

    rl.on("SIGINT", () => {
      muted = false;
      outputStream.write("\n");
      rl.close();
      reject(new Error("Interactive prompt cancelled by user (SIGINT)."));
    });
  });
}

export interface BootstrapSuperAdminInput {
  firstName: string;
  lastName: string;
  email?: string | null;
  phoneNumber?: string | null;
  password: string;
  ipAddress?: string | null;
}

/**
 * Atomically provisions the initial `SUPER_ADMIN` account inside a PostgreSQL transaction
 * guarded by `SELECT pg_advisory_xact_lock(hashtextextended('dsh_super_admin_role_guard', 0))`.
 * Refuses duplicate bootstrap if any `SUPER_ADMIN` record already exists.
 */
export async function bootstrapInitialSuperAdmin(
  input: BootstrapSuperAdminInput,
  executor: DbExecutor = db
): Promise<ManagedUserDto> {
  const firstName = (input.firstName ?? "").trim();
  const lastName = (input.lastName ?? "").trim();

  if (!firstName || firstName.length > 100) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      "First name is required and must be between 1 and 100 characters."
    );
  }

  if (!lastName || lastName.length > 100) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      "Last name is required and must be between 1 and 100 characters."
    );
  }

  let normalizedEmail: string | null = null;
  if (typeof input.email === "string" && input.email.trim().length > 0) {
    try {
      normalizedEmail = normalizeEmail(input.email);
    } catch (err: unknown) {
      throw new AuthDomainError(
        400,
        "VALIDATION_ERROR",
        err instanceof Error ? err.message : "Invalid email address."
      );
    }
  }

  let normalizedPhone: string | null = null;
  if (
    typeof input.phoneNumber === "string" &&
    input.phoneNumber.trim().length > 0
  ) {
    try {
      normalizedPhone = normalizePhoneNumber(input.phoneNumber);
    } catch (err: unknown) {
      throw new AuthDomainError(
        400,
        "VALIDATION_ERROR",
        err instanceof Error ? err.message : "Invalid phone number."
      );
    }
  }

  if (!normalizedEmail && !normalizedPhone) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      "At least one contact method (email or phone number) is required."
    );
  }

  const password = input.password ?? "";
  const pwValidation = validatePassword(password);
  if (!pwValidation.valid) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      pwValidation.errors[0] ?? "Password does not meet security policy."
    );
  }

  if (password.length < SUPER_ADMIN_MIN_PASSWORD_LENGTH) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      `SUPER_ADMIN passwords must be at least ${SUPER_ADMIN_MIN_PASSWORD_LENGTH} characters long.`
    );
  }

  const passwordHash = await hashPassword(password);

  const outcome = await withSuperAdminRoleGuardLock(async (tx) => {
    const existingSuperAdmins = await tx.execute<{ id: string }>(
      sql`SELECT id FROM users WHERE role = 'SUPER_ADMIN' ORDER BY id ASC FOR UPDATE`
    );

    if (existingSuperAdmins.rows.length > 0) {
      await recordSecurityAudit(
        {
          actorUserId: null,
          action: "auth.super_admin.bootstrap_refused_existing",
          entityType: "user",
          entityId: existingSuperAdmins.rows[0].id,
          ipAddress: input.ipAddress ?? "cli-local",
          metadata: {
            existingSuperAdminCount: existingSuperAdmins.rows.length,
          },
        },
        tx
      );
      return { status: "already_exists" as const };
    }

    const duplicateConditions: SQL[] = [];
    if (normalizedEmail) {
      duplicateConditions.push(eq(users.email, normalizedEmail));
    }
    if (normalizedPhone) {
      duplicateConditions.push(eq(users.phoneNumber, normalizedPhone));
    }

    const existingContact = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        duplicateConditions.length === 1
          ? duplicateConditions[0]
          : or(...duplicateConditions)
      )
      .limit(1);

    if (existingContact.length > 0) {
      return { status: "contact_conflict" as const };
    }

    const nowDate = new Date();
    const [created] = await tx
      .insert(users)
      .values({
        firstName,
        lastName,
        email: normalizedEmail,
        phoneNumber: normalizedPhone,
        passwordHash,
        role: "SUPER_ADMIN",
        status: "ACTIVE",
        emailVerifiedAt: normalizedEmail ? nowDate : null,
        phoneVerifiedAt: null,
        createdAt: nowDate,
        updatedAt: nowDate,
      })
      .returning();

    await recordSecurityAudit(
      {
        actorUserId: created.id,
        action: "auth.super_admin.bootstrapped",
        entityType: "user",
        entityId: created.id,
        ipAddress: input.ipAddress ?? "cli-local",
        metadata: {
          role: created.role,
          status: created.status,
          hasEmail: Boolean(normalizedEmail),
          hasPhone: Boolean(normalizedPhone),
        },
      },
      tx
    );

    return {
      status: "created" as const,
      user: created,
    };
  }, executor);

  if (outcome.status === "already_exists") {
    throw new AuthDomainError(
      409,
      "SUPER_ADMIN_ALREADY_BOOTSTRAPPED",
      "An initial SUPER_ADMIN account already exists. Duplicate bootstrap is refused."
    );
  }

  if (outcome.status === "contact_conflict") {
    throw new AuthDomainError(
      409,
      "USER_ALREADY_EXISTS",
      "An account with the provided email or phone number already exists."
    );
  }

  return toManagedUserDto(outcome.user);
}

async function promptLine(
  rl: readline.Interface,
  label: string
): Promise<string> {
  return new Promise((resolve) => {
    rl.question(label, (answer) => resolve(answer.trim()));
  });
}

async function runCli(): Promise<void> {
  try {
    assertNoCliPasswordArguments(process.argv.slice(2));

    console.log("==========================================================");
    console.log(" Digital Services Hub (DSH) — Initial SUPER_ADMIN Bootstrap");
    console.log("==========================================================");

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    let firstName = "";
    let lastName = "";
    let email = "";
    let phoneNumber = "";

    try {
      firstName = await promptLine(rl, "First Name: ");
      lastName = await promptLine(rl, "Last Name: ");
      email = await promptLine(rl, "Email Address (optional if phone set): ");
      phoneNumber = await promptLine(
        rl,
        "Phone Number (Kenyan 07../01../+254.., optional if email set): "
      );
    } finally {
      rl.close();
    }

    const password = await promptHiddenInput(
      `Password (min ${SUPER_ADMIN_MIN_PASSWORD_LENGTH} chars, echo disabled): `
    );
    const confirmPassword = await promptHiddenInput(
      "Confirm Password (echo disabled): "
    );

    if (password !== confirmPassword) {
      throw new AuthDomainError(
        400,
        "PASSWORD_MISMATCH",
        "Password confirmation does not match."
      );
    }

    const created = await bootstrapInitialSuperAdmin({
      firstName,
      lastName,
      email: email || null,
      phoneNumber: phoneNumber || null,
      password,
      ipAddress: "cli-local",
    });

    console.log("\n✓ Initial SUPER_ADMIN bootstrapped successfully:");
    console.log(
      JSON.stringify(
        {
          id: created.id,
          firstName: created.firstName,
          lastName: created.lastName,
          email: created.email,
          phoneNumber: created.phoneNumber,
          role: created.role,
          status: created.status,
          createdAt: created.createdAt,
        },
        null,
        2
      )
    );
  } catch (err: unknown) {
    if (err instanceof AuthDomainError) {
      console.error(`\n[Bootstrap Refused - ${err.code}]: ${err.message}`);
    } else if (err instanceof Error) {
      console.error(`\n[Bootstrap Error]: ${err.message}`);
    } else {
      console.error("\n[Bootstrap Error]: Unexpected failure.");
    }
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  void runCli();
}
