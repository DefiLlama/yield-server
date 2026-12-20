exports.up = (pgm) => {
  pgm.sql(`UPDATE config SET project = 'project-0-lending' WHERE project = 'project-0'`);
};

exports.down = (pgm) => {
  pgm.sql(`UPDATE config SET project = 'project-0' WHERE project = 'project-0-lending'`);
};
