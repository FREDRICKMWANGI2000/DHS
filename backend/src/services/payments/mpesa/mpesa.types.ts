import { z } from "zod";

/** Wire contracts for the Daraja sandbox endpoints used by DSH (validated, never trusted blindly). */

export const oauthResponseSchema = z.object({
  access_token: z.string().min(10).max(4096),
  // Daraja has returned this both as a string ("3599") and as a number.
  expires_in: z.union([z.string().regex(/^\d+$/), z.number().int()]).transform((v) => Number(v)),
});

export const darajaErrorSchema = z.object({
  requestId: z.string().optional(),
  errorCode: z.string().min(1).max(64),
  errorMessage: z.string().max(500).optional(),
});

export const stkPushResponseSchema = z.object({
  MerchantRequestID: z.string().min(1).max(128),
  CheckoutRequestID: z.string().min(1).max(128),
  ResponseCode: z.union([z.string(), z.number()]).transform(String),
  ResponseDescription: z.string().max(500).optional(),
  CustomerMessage: z.string().max(500).optional(),
});

export const stkQueryResponseSchema = z.object({
  ResponseCode: z.union([z.string(), z.number()]).transform(String),
  ResponseDescription: z.string().max(500).optional(),
  MerchantRequestID: z.string().max(128).optional(),
  CheckoutRequestID: z.string().max(128).optional(),
  ResultCode: z.union([z.string(), z.number()]).transform(String).optional(),
  ResultDesc: z.string().max(500).optional(),
});

const callbackItemSchema = z.object({
  Name: z.string().max(64),
  Value: z.union([z.string().max(128), z.number()]).optional(),
});

/** Body Safaricom POSTs to the CallBackURL after the customer answers (or ignores) the prompt. */
export const stkCallbackBodySchema = z.object({
  Body: z.object({
    stkCallback: z.object({
      MerchantRequestID: z.string().min(1).max(128),
      CheckoutRequestID: z.string().min(1).max(128),
      ResultCode: z.union([z.number().int(), z.string().regex(/^-?\d{1,9}$/)]).transform((v) => Number(v)),
      ResultDesc: z.string().max(500),
      CallbackMetadata: z.object({ Item: z.array(callbackItemSchema).max(20) }).optional(),
    }),
  }),
});
export type StkCallbackBody = z.infer<typeof stkCallbackBodySchema>;

export interface StkPushRequest {
  /** Whole KES amount from the database (never from the client). */
  amount: number;
  /** 2547XXXXXXXX */
  msisdn: string;
  /** Up to 12 characters, shown to the customer on the prompt. */
  accountReference: string;
  /** Up to 13 characters. */
  transactionDesc: string;
}

export interface StkPushAcknowledgement {
  merchantRequestId: string;
  checkoutRequestId: string;
  responseCode: string;
  customerMessage: string | null;
}

/** Interpreted STK Query outcome. Only SUCCESS from a query is accepted as proof of payment. */
export type StkQueryOutcome =
  | { kind: "SUCCESS"; resultCode: "0"; resultDesc: string | null; merchantRequestId: string | null; checkoutRequestId: string | null }
  | { kind: "CANCELLED" | "FAILED"; resultCode: string; resultDesc: string | null; merchantRequestId: string | null; checkoutRequestId: string | null }
  | { kind: "PENDING"; detail: string }
  | { kind: "UNKNOWN"; detail: string };

export interface MpesaClient {
  readonly environment: "sandbox";
  getAccessToken(): Promise<string>;
  stkPush(request: StkPushRequest): Promise<StkPushAcknowledgement>;
  stkQuery(checkoutRequestId: string): Promise<StkQueryOutcome>;
}
