// Thrown when a payment, block or message breaks a rule. The text is written for people.
// `cheat`: no honest node would send this, so stop talking to whoever did.
// `later`: it may be fine in a few minutes.
export class Refused extends Error {
  constructor(message, { cheat = false, later = false } = {}) {
    super(message);
    this.cheat = cheat;
    this.later = later;
  }
}

// Someone asked too often.
export class TooMany extends Refused {}
