# fazer.ai projects Trademark Policy

## About this policy

This policy explains how users, contributors, fork maintainers and service providers may use the fazer.ai names and logo. It covers the marks across the Free edition, the Pro edition and the hosted service.

## The marks

FAZER.AI LTDA (Brazil) owns the marks listed below. Filing an application for "fazer.ai projects" at Brazil's INPI is planned but has not yet taken place.

- The name "fazer.ai".
- The name "fazer.ai projects".
- The fazer.ai logo and mark, including the image files under `public/assets/` and the PWA icons generated from `scripts/pwa/glyph.svg`.

## What the license covers

The Free edition's code is licensed under the Apache License 2.0. Section 6 grants no permission to use the licensor's trade names, trademarks, service marks or product names, except for reasonable and customary use to describe the origin of the work and reproduce the contents of the `NOTICE` file. This policy explains permitted uses of the marks; it does not change the software license. The Pro edition and the hosted service have their own terms.

## Uses that need no permission

You may use the marks without asking permission for the following purposes:

- Describe your fork or product as "based on fazer.ai projects" or "a fork of fazer.ai projects".
- Describe compatibility with fazer.ai projects truthfully.
- Run the unmodified Free edition for yourself or your organization with the name and logo it ships with.
- Reproduce the contents of the `NOTICE` file.
- Use the name to refer to the project in articles, tutorials, talks and other writing about it.

## Uses that are not allowed

Without permission from FAZER.AI LTDA, you may not:

- Use "fazer.ai", "fazer.ai projects" or the fazer.ai logo as the name or logo of your own product, service, company or domain.
- Use a name or logo that is confusingly similar to the fazer.ai marks.
- Suggest that FAZER.AI LTDA made, endorses, supports or is affiliated with your fork, product or service.
- Offer a hosted service under the fazer.ai name.

## Forks and derived products

Before distributing a modified version or offering it to others, give it its own name and logo and replace the fazer.ai branding that identifies the application. You may keep "based on fazer.ai projects" as a description. Retain the attribution and notices required by the software license.

The application name is configured in `src/client/lib/brand.ts` through `APP_BRAND` and `BRAND_NAME`, and the fazer.ai wordmark is drawn by `src/client/components/BrandLockup.tsx` from `src/client/components/icons/FazerAiWordmark.tsx`. Replace `scripts/pwa/glyph.svg` and, if used, `scripts/pwa/icon-source.png`, then run `bun pwa:icons` to regenerate the icons, favicons and sidebar mark. Update the `<title>` in `public/index.html` and replace any fazer.ai branding used from `public/assets/`.

## Questions and permission requests

For questions about this policy or permission to use the marks beyond the uses allowed here, contact FAZER.AI LTDA through [fazer.ai](https://fazer.ai).

## Draft status

This policy is a draft under legal review.
