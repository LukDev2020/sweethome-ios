/**
 * SOS delivery settings (firebase-functions params; plain values from functions/.env).
 * Every one has a default, so a deploy never stops to ask for them.
 *
 *   TWILIO_MESSAGING_SERVICE_SID   send SOS SMS through a Twilio Messaging Service
 *                                  (number pool, higher throughput) instead of one
 *                                  from-number. Empty = TWILIO_SMS_FROM / TWILIO_FROM_NUMBER.
 *   SOS_SMS_DISPATCH_PER_SECOND    sendSosSms task queue rate (≈ the SMS throughput Twilio allows)
 *   SOS_VOICE_DISPATCH_PER_SECOND  placeSosCall task queue rate (≈ the account's voice CPS)
 */
import { defineInt, defineString } from "firebase-functions/params";

export const TWILIO_MESSAGING_SERVICE_SID = defineString("TWILIO_MESSAGING_SERVICE_SID", {
  default: "",
  description: "Optional Twilio Messaging Service SID (MG…) for SOS SMS; empty = send from TWILIO_SMS_FROM / TWILIO_FROM_NUMBER",
});

export const SOS_SMS_DISPATCH_PER_SECOND = defineInt("SOS_SMS_DISPATCH_PER_SECOND", {
  default: 1,
  description: "SOS SMS sends per second (Cloud Tasks rate of sendSosSms); match the Twilio sender's throughput",
});

export const SOS_VOICE_DISPATCH_PER_SECOND = defineInt("SOS_VOICE_DISPATCH_PER_SECOND", {
  default: 1,
  description: "SOS calls placed per second (Cloud Tasks rate of placeSosCall); match the Twilio account's voice CPS",
});

/** The Messaging Service SID, or undefined when unset / "disabled". */
export function messagingServiceSid(): string | undefined {
  const v = process.env[TWILIO_MESSAGING_SERVICE_SID.name]?.trim();
  return v && v.toLowerCase() !== "disabled" ? v : undefined;
}
