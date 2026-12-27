'use strict';

function approvalFrame(req) {
  const input = req.input && typeof req.input === 'object' ? req.input : {};
  const reason = [req.pvView?.reason, input.description, req.pvView?.title]
    .find(text => typeof text === 'string' && text.trim());
  return {
    type: 'approval/requested', sessionId: req.sid, rpcId: req.rid, approvalId: req.rid,
    toolName: req.tool || 'tool', reason: reason || `${req.tool || '工具'} 请求确认`,
    ...(typeof input.command === 'string' ? { command: input.command } : typeof input.cmd === 'string' ? { command: input.cmd } : {}),
  };
}

function questionFrame(req) {
  const questions = Array.isArray(req.input && req.input.questions) ? req.input.questions : [];
  return {
    type: 'question/requested', sessionId: req.sid, rpcId: req.rid,
    questions: questions.map((question, index) => ({
      id: `q-${index}`, question: question.question || '', header: question.header || '',
      options: Array.isArray(question.options) ? question.options : [], multiSelect: question.multiSelect === true,
    })),
  };
}

function interactionFrame(req) {
  return req.tool === 'AskUserQuestion' ? questionFrame(req) : approvalFrame(req);
}

function resolvedFrame(req, rid, outcome) {
  if (req && req.tool === 'AskUserQuestion') return { type: 'question/resolved', sessionId: req.sid, questionRpcId: rid };
  return { type: 'approval/resolved', sessionId: req ? req.sid : '', approvalId: rid, outcome: outcome || 'unavailable' };
}

/** Translate AI-HUB's answer shapes to the existing workbench /api/perm body. */
function answerBody(req, value) {
  if (!req || !value) return null;
  if (value.answer) {
    if (req.tool !== 'AskUserQuestion') return null;
    const questions = Array.isArray(req.input && req.input.questions) ? req.input.questions : [];
    const answers = {};
    for (const [index, question] of questions.entries()) {
      const answer = (value.answer.answers || []).find(item => item && item.id === `q-${index}`);
      if (!answer) continue;
      const labels = Array.isArray(answer.selected) ? [...answer.selected] : [];
      if (answer.custom) labels.push(answer.custom);
      answers[question.question || `问题 ${index + 1}`] = labels.join(', ');
    }
    return { rid: req.rid, decision: 'allow', updatedInput: { ...(req.input || {}), answers } };
  }
  return { rid: req.rid, decision: value.outcome === 'allowed-once' ? 'allow' : 'deny' };
}

module.exports = { approvalFrame, questionFrame, interactionFrame, resolvedFrame, answerBody };
