export * from "./enums";
export * from "./users";
export * from "./sessions";
export * from "./audit";
export * from "./wifi";
export * from "./gateway";
export * from "./guest";
export * from "./services";
export * from "./orders";
export * from "./payments";
export * from "./receipts";
export * from "./files";
export * from "./messages";
export * from "./settings";
export * from "./rate-limit";
export * from "./jobs";
export * from "./relations";

import { users } from "./users";
import {
  sessions,
  passwordResetTokens,
  verificationTokens,
  userInvitations,
  userInvitationOutbox,
} from "./sessions";
import { auditLogs } from "./audit";
import { wifiPackages, wifiSessions, customerDevices } from "./wifi";
import { wifiGatewayAttempts } from "./gateway";
import { guestCheckouts } from "./guest";
import { serviceCatalog } from "./services";
import {
  serviceOrders,
  staffAssignments,
  serviceOrderStatusHistory,
} from "./orders";
import {
  payments,
  paymentAttempts,
  paymentCallbackEvents,
} from "./payments";
import { receipts } from "./receipts";
import { serviceOrderFiles } from "./files";
import { serviceOrderMessages } from "./messages";
import { businessSettings } from "./settings";

// Inferred Select & Insert Entity Types (Backend-Only)
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;

export type PasswordResetToken = typeof passwordResetTokens.$inferSelect;
export type NewPasswordResetToken = typeof passwordResetTokens.$inferInsert;

export type VerificationToken = typeof verificationTokens.$inferSelect;
export type NewVerificationToken = typeof verificationTokens.$inferInsert;

export type UserInvitation = typeof userInvitations.$inferSelect;
export type NewUserInvitation = typeof userInvitations.$inferInsert;

export type UserInvitationOutbox = typeof userInvitationOutbox.$inferSelect;
export type NewUserInvitationOutbox = typeof userInvitationOutbox.$inferInsert;

export type AuditLog = typeof auditLogs.$inferSelect;
export type NewAuditLog = typeof auditLogs.$inferInsert;

export type WifiPackage = typeof wifiPackages.$inferSelect;
export type NewWifiPackage = typeof wifiPackages.$inferInsert;

export type WifiSession = typeof wifiSessions.$inferSelect;
export type NewWifiSession = typeof wifiSessions.$inferInsert;

export type WifiGatewayAttempt = typeof wifiGatewayAttempts.$inferSelect;
export type NewWifiGatewayAttempt = typeof wifiGatewayAttempts.$inferInsert;

export type CustomerDevice = typeof customerDevices.$inferSelect;
export type NewCustomerDevice = typeof customerDevices.$inferInsert;

export type ServiceCatalogItem = typeof serviceCatalog.$inferSelect;
export type NewServiceCatalogItem = typeof serviceCatalog.$inferInsert;

export type ServiceOrder = typeof serviceOrders.$inferSelect;
export type NewServiceOrder = typeof serviceOrders.$inferInsert;

export type StaffAssignment = typeof staffAssignments.$inferSelect;
export type NewStaffAssignment = typeof staffAssignments.$inferInsert;

export type ServiceOrderStatusHistoryItem =
  typeof serviceOrderStatusHistory.$inferSelect;
export type NewServiceOrderStatusHistoryItem =
  typeof serviceOrderStatusHistory.$inferInsert;

export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;

export type PaymentAttempt = typeof paymentAttempts.$inferSelect;
export type NewPaymentAttempt = typeof paymentAttempts.$inferInsert;

export type PaymentCallbackEvent = typeof paymentCallbackEvents.$inferSelect;
export type NewPaymentCallbackEvent = typeof paymentCallbackEvents.$inferInsert;

export type ServiceOrderFile = typeof serviceOrderFiles.$inferSelect;
export type NewServiceOrderFile = typeof serviceOrderFiles.$inferInsert;

export type ServiceOrderMessage = typeof serviceOrderMessages.$inferSelect;
export type NewServiceOrderMessage = typeof serviceOrderMessages.$inferInsert;

export type BusinessSetting = typeof businessSettings.$inferSelect;
export type NewBusinessSetting = typeof businessSettings.$inferInsert;

export type Receipt = typeof receipts.$inferSelect;
export type NewReceipt = typeof receipts.$inferInsert;

export type GuestCheckout = typeof guestCheckouts.$inferSelect;
export type NewGuestCheckout = typeof guestCheckouts.$inferInsert;
