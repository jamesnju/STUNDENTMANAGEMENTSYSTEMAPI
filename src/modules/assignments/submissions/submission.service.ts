import { BadRequest, Forbidden, NotFound } from '../../../shared/errors/httpErrors';
import { prisma } from '../../../config/database';
import { attachFilesTo } from '../../../shared/utils/attachFiles';
import {
  requireTeacherProfile,
  requireStudentProfile,
} from '../../../shared/utils/guards';
import { submissionRepository } from './submission.repository';
import { notificationService } from '../../notifications/notification.service';

type AuthUser = { id: string; role: 'ADMIN' | 'TEACHER' | 'STUDENT' | 'PARENT' };

export const submissionService = {
  /** Student submits their own work. */
  async submit(auth: AuthUser, assignmentId: string, input: {
    content?: string;
    fileIds?: string[];
  }) {
    const student = await requireStudentProfile(auth.id);

    const assignment = await prisma.assignment.findFirst({
      where: { id: assignmentId, deletedAt: null },
      select: {
        id: true,
        status: true,
        dueAt: true,
        classId: true,
        subjectId: true,
      },
    });
    if (!assignment) throw NotFound('Assignment not found');
    if (assignment.status === 'DRAFT') throw BadRequest('Assignment not published');
    if (assignment.status === 'CLOSED') throw BadRequest('Assignment is closed');

    const enrolled = await prisma.classEnrollment.findFirst({
      where: { studentId: student.id, classId: assignment.classId, isActive: true },
      select: { id: true },
    });
    if (!enrolled) throw Forbidden('Not enrolled in this class');

    if (assignment.dueAt && new Date() > assignment.dueAt) {
      throw BadRequest('Assignment is past due');
    }

    const existing = await submissionRepository.findForStudent(assignmentId, student.id);
    if (existing) {
      throw BadRequest('You have already submitted this assignment');
    }

    const submission = await submissionRepository.create({
      assignment: { connect: { id: assignmentId } },
      student: { connect: { id: student.id } },
      content: input.content,
    });

    if (input.fileIds?.length) {
      await attachFilesTo(input.fileIds, 'submissionId', submission.id, auth.id);
    }

const [assignmentRow, studentRow] = await Promise.all([
  prisma.assignment.findUnique({
    where: { id: assignmentId },
    select: {
      title: true,
      teacherId: true,
      class: { select: { name: true } },
      teacher: { select: { userId: true, firstName: true, lastName: true } },
    },
  }),
  prisma.student.findUnique({
    where: { id: student.id },
    select: { firstName: true, lastName: true },
  }),
]);

if (assignmentRow && studentRow) {
  // Fire-and-forget: a notification failure must not roll back the submission
  notificationService
    .create({
      title: `New submission: ${assignmentRow.title}`,
      body: `${studentRow.firstName} ${studentRow.lastName} submitted work for ${assignmentRow.title} (${assignmentRow.class.name}).`,
      audience: 'TEACHERS',            // placeholder — overridden by recipientUserIds
      channels: ['EMAIL', 'IN_APP'],
      scheduledFor: null,
      createdById: auth.id,            // student's User.id — the "actor"
      recipientUserIds: [assignmentRow.teacher.userId],
    })
    .catch(() => {
      /* swallow — delivery is best-effort */
    });
}
    return submissionRepository.findById(submission.id);
  },

  /** Teacher (or admin) lists submissions for one of their assignments. */
  async listForAssignment(auth: AuthUser, assignmentId: string, query: {
    skip: number;
    take: number;
    status?: 'ungraded' | 'graded';
  }) {
    const assignment = await prisma.assignment.findFirst({
      where: { id: assignmentId, deletedAt: null },
      select: { id: true, teacherId: true },
    });
    if (!assignment) throw NotFound('Assignment not found');

    if (auth.role !== 'ADMIN') {
      const teacher = await requireTeacherProfile(auth.id);
      if (assignment.teacherId !== teacher.id) throw Forbidden('Not your assignment');
    }

    const [items, total] = await submissionRepository.listForAssignment({
      assignmentId,
      skip: query.skip,
      take: query.take,
      status: query.status,
    });
    return { items, total };
  },

  /** Get one submission (teacher/admin, or the student it belongs to). */
  async getById(auth: AuthUser, submissionId: string) {
    const submission = await submissionRepository.findById(submissionId);
    if (!submission) throw NotFound('Submission not found');

    if (auth.role === 'ADMIN') return submission;

    if (auth.role === 'TEACHER') {
      const teacher = await requireTeacherProfile(auth.id);
      const assignment = await prisma.assignment.findUnique({
        where: { id: submission.assignmentId },
        select: { teacherId: true },
      });
      if (assignment?.teacherId !== teacher.id) throw Forbidden('Not your assignment');
      return submission;
    }

    if (auth.role === 'STUDENT') {
      const student = await requireStudentProfile(auth.id);
      if (submission.studentId !== student.id) throw Forbidden('Not your submission');
      return submission;
    }

    throw Forbidden();
  },

  /** Student's own submission for an assignment. */
  async getMine(auth: AuthUser, assignmentId: string) {
    const student = await requireStudentProfile(auth.id);
    const submission = await submissionRepository.findForStudent(assignmentId, student.id);
    if (!submission) throw NotFound('You have not submitted this assignment');
    return submission;
  },

  /** Teacher grades a submission. */
  async grade(auth: AuthUser, submissionId: string, input: {
  grade: number;
  feedback?: string;
}) {
  const submission = await submissionRepository.findById(submissionId);
  if (!submission) throw NotFound('Submission not found');

  // Determine the grader's Teacher.id
  let graderId: string;
  if (auth.role === 'ADMIN') {
    // Admins grade on behalf of the assignment's owning teacher
    const assignment = await prisma.assignment.findUnique({
      where: { id: submission.assignmentId },
      select: { teacherId: true },
    });
    if (!assignment) throw NotFound('Assignment not found');
    graderId = assignment.teacherId;
  } else {
    const teacher = await requireTeacherProfile(auth.id);
    const assignment = await prisma.assignment.findUnique({
      where: { id: submission.assignmentId },
      select: { teacherId: true },
    });
    if (assignment?.teacherId !== teacher.id) throw Forbidden('Not your assignment');
    graderId = teacher.id;
  }

  const updated = await submissionRepository.update(submissionId, {
    grade: input.grade,
    feedback: input.feedback,
    gradedAt: new Date(),
    gradedBy: { connect: { id: graderId } },
  });

  // ── Notify student + parent (fire-and-forget) ─────────────
  const detail = await prisma.submission.findUnique({
    where: { id: submissionId },
    select: {
      assignment: {
        select: {
          title: true,
          class: { select: { name: true } },
          subject: { select: { name: true } },
        },
      },
      student: {
        select: {
          userId: true,
          firstName: true,
          lastName: true,
          parent: { select: { userId: true, firstName: true } },
        },
      },
    },
  });

  if (detail) {
    const { assignment, student } = detail;
    const feedbackSuffix = input.feedback
      ? ` Feedback: ${input.feedback}`
      : '';

    // 1) Student notification
    notificationService
      .create({
        title: `Graded: ${assignment.title}`,
        body:
          `Your submission for ${assignment.title} (${assignment.subject.name} • ${assignment.class.name}) ` +
          `was graded ${input.grade}.${feedbackSuffix}`,
        audience: 'STUDENTS',
        channels: ['EMAIL', 'IN_APP'],
        scheduledFor: null,
        createdById: auth.id,           // grader's User.id
        recipientUserIds: [student.userId],
      })
      .catch(() => undefined);

    // 2) Parent notification (if linked)
    if (student.parent?.userId) {
      notificationService
        .create({
          title: `Child graded: ${assignment.title}`,
          body:
            `${student.firstName} ${student.lastName} received ${input.grade} on ` +
            `${assignment.title} (${assignment.subject.name} • ${assignment.class.name}).${feedbackSuffix}`,
          audience: 'PARENTS',
          channels: ['EMAIL', 'IN_APP'],
          scheduledFor: null,
          createdById: auth.id,
          recipientUserIds: [student.parent.userId],
        })
        .catch(() => undefined);
    }
  }

  return updated;
}
  // async grade(auth: AuthUser, submissionId: string, input: {
  //   grade: number;
  //   feedback?: string;
  // }) {
  //   const submission = await submissionRepository.findById(submissionId);
  //   if (!submission) throw NotFound('Submission not found');

  //   let graderId: string;
  //   if (auth.role === 'ADMIN') {
  //     const teacher = await prisma.teacher.findUnique({
  //       where: { id: submission.assignmentId ? undefined : undefined },
  //       select: { id: true },
  //     });
  //     // Admins can grade but need a valid Teacher FK if the schema requires it.
  //     // Fallback: use the assignment's owning teacher.
  //     const assignment = await prisma.assignment.findUnique({
  //       where: { id: submission.assignmentId },
  //       select: { teacherId: true },
  //     });
  //     if (!assignment) throw NotFound('Assignment not found');
  //     graderId = assignment.teacherId;
  //   } else {
  //     const teacher = await requireTeacherProfile(auth.id);
  //     const assignment = await prisma.assignment.findUnique({
  //       where: { id: submission.assignmentId },
  //       select: { teacherId: true },
  //     });
  //     if (assignment?.teacherId !== teacher.id) throw Forbidden('Not your assignment');
  //     graderId = teacher.id;
  //   }

  //   if (submission.gradedAt && submission.gradedById !== graderId) {
  //     // Let the same grader re-grade; block cross-grader overwrite.
  //     // (You can relax this later with a settings flag.)
  //   }

  //   return submissionRepository.update(submissionId, {
  //     grade: input.grade,
  //     feedback: input.feedback,
  //     gradedAt: new Date(),
  //     gradedBy: { connect: { id: graderId } },
  //   });
  // },


};