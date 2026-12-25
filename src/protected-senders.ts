// Senders that are never newsletters, whatever their emails look like: banks and brokers, loans and
// student aid, government, schools (.edu), email providers, utilities and telecoms, healthcare, and
// shipping / postal. They send statements, security notices and deliveries the user needs, and most
// also send marketing with an unsubscribe link, which is what used to put them on the Newsletters
// page (and offer them for batch unsubscribe).
//
// A protected sender counts as an account, which the privacy score needs (./privacy-score.ts).
// Mirrors ghostsweep/lib/protected-senders.ts: keep the two in step.

export type ProtectedReason =
    | "financial"
    | "government"
    | "education"
    | "email_provider"
    | "utilities"
    | "healthcare"
    | "shipping";

export const PROTECTED_REASON_LABEL: Record<ProtectedReason, string> = {
    financial: "Bank or financial",
    government: "Government",
    education: "School or university",
    email_provider: "Email provider",
    utilities: "Utility or telecom",
    healthcare: "Healthcare",
    shipping: "Shipping or postal",
};

/** services.category values that are always protected */
const CATEGORY_REASON: Record<string, ProtectedReason> = {
    "Financial & Payments": "financial",
    "Government & Identity": "government",
    "Telecom & Utilities": "utilities",
};

/** Registrable domains (and their subdomains) by reason. Not exhaustive: categories and keywords cover the rest. */
const DOMAINS: Record<ProtectedReason, string[]> = {
    financial: [
        "chase.com", "bankofamerica.com", "bofa.com", "wellsfargo.com", "citi.com", "citibank.com", "capitalone.com",
        "usbank.com", "pnc.com", "truist.com", "td.com", "tdbank.com", "discover.com", "americanexpress.com", "aexp.com",
        "ally.com", "chime.com", "sofi.com", "navyfederal.org", "usaa.com", "schwab.com", "fidelity.com", "vanguard.com",
        "robinhood.com", "etrade.com", "morganstanley.com", "interactivebrokers.com", "webull.com", "wealthfront.com",
        "betterment.com", "coinbase.com", "kraken.com", "gemini.com", "paypal.com", "venmo.com", "cash.app", "squareup.com",
        "wise.com", "revolut.com", "monzo.com", "barclays.co.uk", "hsbc.com", "hsbc.co.uk", "lloydsbank.co.uk", "natwest.com",
        "santander.co.uk", "nationwide.co.uk", "rbcroyalbank.com", "scotiabank.com", "bmo.com", "cibc.com",
        "creditkarma.com", "experian.com", "equifax.com", "transunion.com", "intuit.com", "turbotax.com", "hrblock.com",
        "navient.com", "nelnet.com", "salliemae.com", "mohela.com", "aidvantage.com", "edfinancial.com", "studentaid.gov",
        "lendingclub.com", "upstart.com", "prosper.com", "rocketmortgage.com", "affirm.com", "klarna.com", "afterpay.com",
    ],
    government: ["irs.gov", "ssa.gov", "usps.gov", "login.gov", "id.me", "gov.uk", "service.gov.uk", "canada.ca", "dmv.org"],
    education: [],
    email_provider: [
        "google.com", "accounts.google.com", "gmail.com", "microsoft.com", "outlook.com", "live.com", "hotmail.com",
        "yahoo.com", "yahoo-inc.com", "aol.com", "icloud.com", "apple.com", "proton.me", "protonmail.com", "zoho.com",
        "fastmail.com", "gmx.com", "mail.com", "tutanota.com", "tuta.com",
    ],
    utilities: [
        "verizon.com", "verizonwireless.com", "att.com", "t-mobile.com", "xfinity.com", "comcast.net", "spectrum.com",
        "charter.com", "cox.com", "frontier.com", "centurylink.com", "vodafone.com", "vodafone.co.uk", "ee.co.uk", "bt.com",
        "o2.co.uk", "sky.com", "virginmedia.com", "coned.com", "pge.com", "duke-energy.com", "nationalgrid.com",
        "dominionenergy.com", "southerncompany.com", "octopus.energy", "britishgas.co.uk",
    ],
    healthcare: [
        "mychart.com", "epic.com", "kp.org", "kaiserpermanente.org", "cvs.com", "cvshealth.com", "walgreens.com",
        "aetna.com", "cigna.com", "anthem.com", "uhc.com", "unitedhealthcare.com", "optum.com", "humana.com", "bcbs.com",
        "labcorp.com", "questdiagnostics.com", "zocdoc.com", "onemedical.com", "teladoc.com", "goodrx.com", "nhs.uk",
        "nhs.net", "followmyhealth.com", "patientportal.com", "athenahealth.com",
    ],
    shipping: [
        "usps.com", "ups.com", "fedex.com", "dhl.com", "dhl.de", "royalmail.com", "parcelforce.com", "canadapost.ca",
        "postescanada-canadapost.ca", "auspost.com.au", "evri.com", "hermesworld.com", "dpd.co.uk", "dpd.com", "ontrac.com",
        "lasership.com", "purolator.com", "postnl.nl", "laposte.fr", "deutschepost.de",
    ],
};

/** Words in the domain's labels that mark a protected sender ("firstcitizensbank.com", "bluecrossma.org"). */
const KEYWORDS: [ProtectedReason, RegExp][] = [
    ["financial", /(^|[.-])(bank|banking|creditunion|fcu|mortgage|brokerage|securities|studentloans?)([.-]|$)|bank(ing)?$|creditunion|fcu$|federalcredit/],
    ["healthcare", /(^|[.-])(health|healthcare|hospital|clinic|medical|pharmacy|patient|dental|bluecross|blueshield)([.-]|$)|bluecross|blueshield|mychart|patientportal/],
    ["shipping", /(^|[.-])(post|postal|parcel|courier)([.-]|$)/],
];

function hostOf(domain: string | null | undefined): string {
    return (domain ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
}

function matchesDomain(host: string, list: string[]): boolean {
    return list.some((d) => host === d || host.endsWith(`.${d}`));
}

export interface SenderInfo {
    domain?: string | null;
    category?: string | null;
}

/** Why this sender must never be treated as a newsletter, or null if it may be. */
export function protectedReason(sender: SenderInfo | null | undefined): ProtectedReason | null {
    if (!sender) return null;
    const host = hostOf(sender.domain);
    if (host) {
        // Government and schools by top-level domain: .gov, .gov.uk, .mil, .edu, .ac.uk, .edu.au ...
        if (/(^|\.)(gov|mil)(\.[a-z]{2})?$/.test(host) || /(^|\.)gc\.ca$/.test(host)) return "government";
        if (/(^|\.)edu(\.[a-z]{2})?$/.test(host) || /(^|\.)ac\.[a-z]{2}$/.test(host)) return "education";
        for (const reason of Object.keys(DOMAINS) as ProtectedReason[]) {
            if (matchesDomain(host, DOMAINS[reason])) return reason;
        }
    }
    const byCategory = sender.category ? CATEGORY_REASON[sender.category] : undefined;
    if (byCategory) return byCategory;
    if (host) {
        const labels = host.split(".").slice(0, -1).join("."); // without the TLD
        for (const [reason, rx] of KEYWORDS) if (rx.test(labels)) return reason;
    }
    return null;
}
