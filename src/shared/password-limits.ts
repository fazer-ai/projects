// NOTE: the bounds of a new password, one definition for the routes that take one (signup, reset)
// and the forms that ask for it, so an over-long password is refused on the form instead of by a
// generic 422 after the person already spent a mailed code on it. bcrypt reads at most 72 bytes, so
// the maximum is a cap on request size, not on what is hashed.
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 256;
