import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QuestionAnswerContent } from './QuestionAnswerContent';

// Regression coverage for the chat-interface crash where an AskUserQuestion
// payload loaded from a session transcript arrives with a non-array `questions`
// or a question missing its `options` array. Rendering must degrade gracefully
// instead of throwing "TypeError: e.map is not a function".

test('renders without throwing when questions is a non-array value', () => {
  assert.doesNotThrow(() => {
    renderToStaticMarkup(
      React.createElement(QuestionAnswerContent, {
        // Malformed: object instead of an array
        questions: { 0: { question: 'q?', options: [{ label: 'a' }] } } as never,
        answers: {},
      }),
    );
  });
});

test('renders without throwing when a question is missing options[]', () => {
  assert.doesNotThrow(() => {
    renderToStaticMarkup(
      React.createElement(QuestionAnswerContent, {
        questions: [{ question: 'Pick one?', header: 'H' } as never],
        answers: { 'Pick one?': 'X' },
      }),
    );
  });
});

test('renders without throwing when options[] contains malformed entries', () => {
  assert.doesNotThrow(() => {
    renderToStaticMarkup(
      React.createElement(QuestionAnswerContent, {
        questions: [{ question: 'Pick one?', options: [null, 'oops', { label: 'A' }] } as never],
        answers: { 'Pick one?': 'A, Custom' },
      }),
    );
  });
});

test('renders without throwing when a questions entry is null/non-object', () => {
  assert.doesNotThrow(() => {
    renderToStaticMarkup(
      React.createElement(QuestionAnswerContent, {
        questions: [null, 'oops', { question: 'Ok?', options: [{ label: 'A' }] }] as never,
        answers: {},
      }),
    );
  });
});

test('renders without throwing when an answer is a non-string value', () => {
  assert.doesNotThrow(() => {
    renderToStaticMarkup(
      React.createElement(QuestionAnswerContent, {
        questions: [{ question: 'Pick one?', options: [{ label: 'A' }] }],
        // Malformed: answer is an object instead of the expected string
        answers: { 'Pick one?': { unexpected: true } } as never,
      }),
    );
  });
});

test('still renders a well-formed question + answer', () => {
  const html = renderToStaticMarkup(
    React.createElement(QuestionAnswerContent, {
      questions: [{ question: 'Pick one?', header: 'H', options: [{ label: 'A' }, { label: 'B' }] }],
      answers: { 'Pick one?': 'A' },
    }),
  );
  assert.ok(html.includes('Pick one?'));
});

// A live agent's transcript carries the answers only in the tool result text.
test('answers are read from a live agent tool result', async () => {
  const { parseQuestionAnswersFromResult } = await import('./QuestionAnswerContent');
  const questions = [
    { question: 'Do you prefer Tea or Coffee?', options: [{ label: 'Tea' }, { label: 'Coffee' }] },
    { question: 'Which sizes?', options: [{ label: 'S' }, { label: 'L' }], multiSelect: true },
  ];
  const result = {
    content: 'Your questions have been answered: "Do you prefer Tea or Coffee?"="Coffee", "Which sizes?"="S, L". You can now continue with these answers in mind.',
    isError: false,
  };
  assert.deepEqual(parseQuestionAnswersFromResult(result, questions), {
    'Do you prefer Tea or Coffee?': 'Coffee',
    'Which sizes?': 'S, L',
  });
  // Content blocks, a custom answer with a quote in it, and an unanswered question.
  assert.deepEqual(
    parseQuestionAnswersFromResult(
      { content: [{ type: 'text', text: 'User has answered your questions: "Do you prefer Tea or Coffee?"="the "good" one".' }] },
      questions,
    ),
    { 'Do you prefer Tea or Coffee?': 'the "good" one' },
  );
  assert.deepEqual(parseQuestionAnswersFromResult(null, questions), {});
  assert.deepEqual(parseQuestionAnswersFromResult({ content: 'declined' }, 'nope'), {});
});

test('an open question reads as waiting, an unanswered finished one as skipped', () => {
  const questions = [{ question: 'Pick one?', options: [{ label: 'A' }] }] as never;
  const open = renderToStaticMarkup(React.createElement(QuestionAnswerContent, { questions, answers: {}, pending: true }));
  assert.match(open, /Waiting for your answer/);
  const done = renderToStaticMarkup(React.createElement(QuestionAnswerContent, { questions, answers: {} }));
  assert.match(done, /Skipped/);
});
