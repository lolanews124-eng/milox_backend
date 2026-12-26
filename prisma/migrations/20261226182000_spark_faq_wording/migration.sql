-- If the earlier help update already used reaction, switch that wording to Spark.
UPDATE "support_faq_articles"
SET
  "body" = replace("body", 'send a reaction', 'send a Spark'),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "body" LIKE '%send a reaction%';

UPDATE "support_faq_articles"
SET
  "body" = replace("body", 'sending reactions', 'sending Sparks'),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "body" LIKE '%sending reactions%';

UPDATE "support_faq_articles"
SET
  "title" = 'What are Sparks?',
  "body" = 'A Spark is a Points gift you can send on a profile or post. Open Send Spark, pick a type, and confirm.

Each Spark type uses a different number of Milox Points. The cost is shown before you send. Sparks are a way to stand out. They do not open chat by themselves.

Make sure you have enough Points. You can check your balance in Settings → Milox Points.',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "slug" = 'strikes'
  AND "title" = 'What are reactions?';
