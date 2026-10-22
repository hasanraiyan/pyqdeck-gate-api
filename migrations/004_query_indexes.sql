-- Indexes for the read API's hot queries.

-- Every question query filters on status = 'published' and orders by edition and number.
-- A partial index is smaller and stays correct as drafts come and go.
create index questions_published_edition on questions (edition_id, original_number)
  where status = 'published';

-- Topic and subject filters, the syllabus counts and the per-question topic list all walk
-- question_topics from the topic side. Covering both columns makes those index-only scans.
create index question_topics_topic_question on question_topics (topic_id, question_id);

-- The question list sorts editions by year, paper and session.
create index editions_year_paper on editions (year desc, paper_code, session);
