export class MobileRegistrationOwnershipError extends Error {
  constructor() {
    super(
      "Mobile installation or push token is already registered to another tenant identity.",
    );
    this.name = "MobileRegistrationOwnershipError";
  }
}
