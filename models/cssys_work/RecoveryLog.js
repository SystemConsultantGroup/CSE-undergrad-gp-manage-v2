module.exports = function (sequelize, DataTypes) {
  return sequelize.define(
    'RecoveryLog',
    {
      UserId: { type: DataTypes.INTEGER, allowNull: false },
      StudentFileId: { type: DataTypes.INTEGER, allowNull: false, unique: true },
      section: { type: DataTypes.STRING(32), allowNull: false },
      recoveryId: { type: DataTypes.UUID, allowNull: false },
      time: { type: DataTypes.DATE, allowNull: false },
      ip: { type: DataTypes.STRING(127), allowNull: false },
    },
    { tableName: 'cssys_work_recovery_log' },
  );
};
